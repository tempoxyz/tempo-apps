import * as Address from 'ox/Address'
import { VirtualAddress } from 'ox/tempo'
import type * as Hex from 'ox/Hex'
import type { AbiEvent, Log, TransactionReceipt } from 'viem'
import {
	decodeAbiParameters,
	decodeFunctionData,
	keccak256,
	parseEventLogs,
	toEventSelector,
	zeroAddress,
	zeroHash,
} from 'viem'
import { Addresses } from 'viem/tempo'
import {
	Abis,
	allAbis,
	earnEventsAbi,
	propAmmEventsAbi,
	zoneFactoryAbi,
	zoneOutboxAbi,
	zonePortalAbi,
} from '#lib/abis'
import {
	getZonePortalId,
	isZonePortalAddress as isDeterministicZonePortalAddress,
} from '#lib/domain/zones'
import {
	isEarnInterestPayout,
	knownEarnShareOf,
} from '#lib/domain/earn-distributors'
import { decodeMemoForDisplay, isMppAttributionMemo } from '#lib/domain/memo'
import { HexFormatter } from '#lib/formatting'
import { findBurnAtTransfers } from '#lib/domain/tx-event-groups'
import {
	decodeHotWord,
	findPropAmmV2Pair,
	type PropAmmShapeLevel,
} from '#lib/propamm'
import type { GetPropAmmShapeFn } from '#lib/domain/propamm-shapes'
import type * as Tip20 from './tip20'

const abi = allAbis
const earnEventActionOverrides: Record<string, string> = {
	'Deposited(address,address,uint256,uint256)': 'Deposit to Earn',
	'Deposited(address,uint256,uint256)': 'Deposit to Earn',
	'EarnDeposit(bytes32,address,address,uint256,uint256,uint256,bytes32)':
		'Deposit to Earn',
	'EarnRedeem(bytes32,address,address,uint256,uint256,uint256,bytes32)':
		'Withdraw from Earn',
	'EarnVaultInitialized(address)': 'Earn Strategy Connected',
	'Redeemed(address,address,uint256,uint256)': 'Withdraw from Earn',
	'Redeemed(address,uint256,uint256)': 'Withdraw from Earn',
	'VenueSharesDeposited(address,address,uint256,uint256,uint256)':
		'Deposit to Earn',
	'VenueSharesDeposited(address,uint256,uint256)': 'Deposit to Earn',
	'WithdrewExact(address,address,uint256,uint256)': 'Withdraw from Earn',
	'WithdrewExact(address,uint256,uint256)': 'Withdraw from Earn',
	// Async withdrawal steps, when the receipt-level Earn summary can't apply.
	'RedeemRequested(bytes32,address,address,uint256)': 'Request Earn Withdrawal',
	'RedeemRequested(bytes32,address,uint128)': 'Request Earn Withdrawal',
	'RedeemFinalized(bytes32,address,uint256,address,uint256)':
		'Withdraw from Earn',
	'RedeemClaimed(bytes32,address,uint256)': 'Claim Earn Withdrawal',
	'RedeemCancelled(bytes32,address,uint256)': 'Cancel Earn Withdrawal',
	'RedeemCancelledOnQueue(bytes32,uint128)': 'Cancel Earn Withdrawal',
	'RewardClaimed(address,uint256,uint256)': 'Claim Earn Rewards',
	'Funded(address,uint256,uint256)': 'Add Funds to Earn',
	'AssetsFunded(address,uint256,uint256)': 'Add Earn Rewards',
	'EngineMigrated(address,address,uint256,uint256,uint256,uint256,uint256,uint256)':
		'Migrate Earn Strategy',
}

function formatEarnEventAction(event: AbiEvent): string {
	const signature = getEventSignature(event)
	const override = earnEventActionOverrides[signature]
	if (override) return override
	return event.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
}

function getEventSignature(event: AbiEvent): string {
	return `${event.name}(${event.inputs.map((input) => input.type).join(',')})`
}

const earnEventActions = new Map(
	earnEventsAbi.map((event) => [
		toEventSelector(event).toLowerCase(),
		formatEarnEventAction(event),
	]),
)
const earnEventSignatures = new Map(
	earnEventsAbi.map((event) => [
		toEventSelector(event).toLowerCase(),
		getEventSignature(event),
	]),
)
const propAmmTradeSelector = toEventSelector(propAmmEventsAbi[0]).toLowerCase()
const propAmmFillSelector = toEventSelector(propAmmEventsAbi[1]).toLowerCase()
const propAmmPostedSelector = toEventSelector(propAmmEventsAbi[2]).toLowerCase()
const propAmmRefilledSelector = toEventSelector(
	propAmmEventsAbi[3],
).toLowerCase()

function formatBps(bps: number): string {
	return `${Number(bps.toFixed(2))} bp`
}

const PROP_AMM_FACTOR_ONE = 100_000_000n

/**
 * One side of a v2 quote as a resting order (LadderMath.sol): its best level's
 * price, mid * (1 +/- (spread * widthScale + widen * 1000) / 1e8), and the
 * base its levels hold, size * sizeUnit * depthScale / 1000 each.
 */
function propAmmQuoteSide(
	levels: readonly PropAmmShapeLevel[],
	sizeUnit: bigint,
	word: ReturnType<typeof decodeHotWord>,
	bid: boolean,
) {
	const widen = bid ? word.bidWiden : word.askWiden
	const offset = (spread: number) =>
		BigInt(spread) * BigInt(word.widthScale) + BigInt(widen) * 1000n
	// Bid levels at or past the floor can't fill.
	const live = levels.filter(
		(level) => !bid || offset(level.spread) < PROP_AMM_FACTOR_ONE,
	)
	const best = live[0]
	if (!best || word.depthScale === 0) return undefined
	const bestOffset = offset(best.spread)
	const factor = bid
		? PROP_AMM_FACTOR_ONE - bestOffset
		: PROP_AMM_FACTOR_ONE + bestOffset
	const depth = live.reduce(
		(sum, level) =>
			sum + (BigInt(level.size) * sizeUnit * BigInt(word.depthScale)) / 1000n,
		0n,
	)
	return {
		price: (word.mid * factor) / PROP_AMM_FACTOR_ONE,
		bps: Number(bestOffset) / 10_000,
		widenBps: widen / 10,
		levels: live.length,
		depth,
	}
}

/** A 1/1000 scale as a multiplier, such as 1x or 0.5x. */
function formatScale(scale: number): string {
	return `${Number((scale / 1000).toFixed(3))}x`
}

function formatUnixSeconds(seconds: number): string {
	return `${new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

type PropAmmFillArgs = {
	taker: Address.Address
	amountIn: bigint
	amountOut: bigint
}

/**
 * A transfer's position in the receipt and the token that emitted it, as the
 * log spells it: only a matched transfer's token is checksummed, so an
 * emitter spelled in invalid mixed case can't fail the whole receipt.
 */
type PropAmmTransfer = { index: number; token: string }

/**
 * A receipt's transfers, each list in log order, keyed so that every propAMM
 * Fill or TradeExecuted resolves its settlement transfers by lookup rather
 * than by scanning the receipt. A receipt can carry thousands of trade-like
 * logs from any contract, so a scan per trade would grow with the square of
 * its log count.
 */
type PropAmmTransferIndex = {
	/** `from:to:amount`: a Fill's input and output legs. */
	route: Map<string, PropAmmTransfer[]>
	/** `token:from:to:amount`: a TradeExecuted's input leg. */
	tokenRoute: Map<string, PropAmmTransfer[]>
	/** `token:from:amount`: a TradeExecuted's output leg, to any recipient. */
	tokenSource: Map<string, PropAmmTransfer[]>
}

const propAmmTransferIndexes = new WeakMap<
	readonly Log<bigint, number, boolean, AbiEvent>[],
	PropAmmTransferIndex
>()

function addressKey(address: Address.Address): string {
	return address.toLowerCase()
}

function pushTransfer(
	map: Map<string, PropAmmTransfer[]>,
	key: string,
	transfer: PropAmmTransfer,
) {
	const list = map.get(key)
	if (list) list.push(transfer)
	else map.set(key, [transfer])
}

/** Builds a receipt's transfer index once and reuses it for the same events. */
function getPropAmmTransferIndex(
	events: readonly Log<bigint, number, boolean, AbiEvent>[],
): PropAmmTransferIndex {
	const cached = propAmmTransferIndexes.get(events)
	if (cached) return cached
	const index: PropAmmTransferIndex = {
		route: new Map(),
		tokenRoute: new Map(),
		tokenSource: new Map(),
	}
	events.forEach((event, position) => {
		if (!isTransferEvent(event)) return
		const { from, to, amount } = event.args
		const transfer = { index: position, token: event.address }
		const token = addressKey(event.address)
		const route = `${addressKey(from)}:${addressKey(to)}:${amount}`
		pushTransfer(index.route, route, transfer)
		pushTransfer(index.tokenRoute, `${token}:${route}`, transfer)
		pushTransfer(
			index.tokenSource,
			`${token}:${addressKey(from)}:${amount}`,
			transfer,
		)
	})
	propAmmTransferIndexes.set(events, index)
	return index
}

/**
 * A v2 Fill names no tokens: the Settler pulls the input from the taker into
 * the venue, and the venue pays the output to the taker, both in the same
 * transaction. Returns the first of each of those two transfers, matched by
 * account and amount.
 */
function findPropAmmFillTransfers(
	fill: ParsedEvent,
	events: readonly Log<bigint, number, boolean, AbiEvent>[],
): {
	input: { index: number; token: Address.Address } | undefined
	output: { index: number; token: Address.Address } | undefined
} {
	const { taker, amountIn, amountOut } = fill.args as PropAmmFillArgs
	const { route } = getPropAmmTransferIndex(events)
	const venue = addressKey(fill.address)
	const account = addressKey(taker)
	const inputKey = `${account}:${venue}:${amountIn}`
	const outputKey = `${venue}:${account}:${amountOut}`
	const input = route.get(inputKey)?.[0]
	// A transfer that could settle either leg settles the input.
	const output = outputKey === inputKey ? undefined : route.get(outputKey)?.[0]
	return {
		input: input && { index: input.index, token: checksumAddress(input.token) },
		output: output && {
			index: output.index,
			token: checksumAddress(output.token),
		},
	}
}

type CreateAmount = (value: bigint, token: Address.Address) => Amount

function eventArgument(event: ParsedEvent, name: string): unknown {
	return (event.args as Record<string, unknown>)[name]
}

function eventBigInt(event: ParsedEvent, name: string): bigint | undefined {
	const value = eventArgument(event, name)
	return typeof value === 'bigint' ? value : undefined
}

function eventAddress(
	event: ParsedEvent,
	name: string,
): Address.Address | undefined {
	const value = eventArgument(event, name)
	return typeof value === 'string' && Address.validate(value)
		? Address.checksum(value)
		: undefined
}

function findEarnToken(
	events: ParsedEvent[],
	params: {
		amount: bigint
		from?: Address.Address | undefined
		to?: Address.Address | undefined
		kind?: 'mint' | 'burn' | 'transfer' | undefined
		exclude?: Address.Address | undefined
	},
): Address.Address | undefined {
	for (const candidate of events) {
		if (eventBigInt(candidate, 'amount') !== params.amount) continue
		if (params.exclude && Address.isEqual(candidate.address, params.exclude))
			continue

		const from = eventAddress(candidate, 'from')
		const to = eventAddress(candidate, 'to')
		if (params.from && (!from || !Address.isEqual(from, params.from))) continue
		if (params.to && (!to || !Address.isEqual(to, params.to))) continue
		if (params.kind === 'mint' && candidate.eventName !== 'Mint') continue
		if (params.kind === 'burn' && candidate.eventName !== 'Burn') continue
		if (
			params.kind === 'transfer' &&
			candidate.eventName !== 'Transfer' &&
			candidate.eventName !== 'TransferWithMemo'
		)
			continue
		if (
			candidate.eventName !== 'Mint' &&
			candidate.eventName !== 'Burn' &&
			candidate.eventName !== 'Transfer' &&
			candidate.eventName !== 'TransferWithMemo'
		)
			continue

		return Address.checksum(candidate.address)
	}
	return undefined
}

function findEarnSendRecipient(
	events: ParsedEvent[],
	params: {
		amount: bigint
		from: Address.Address
		token: Address.Address
	},
): Address.Address | undefined {
	for (const candidate of events) {
		if (
			candidate.eventName !== 'Transfer' &&
			candidate.eventName !== 'TransferWithMemo'
		)
			continue
		if (!Address.isEqual(candidate.address, params.token)) continue
		if (eventBigInt(candidate, 'amount') !== params.amount) continue

		const from = eventAddress(candidate, 'from')
		const to = eventAddress(candidate, 'to')
		if (!from || !to || !Address.isEqual(from, params.from)) continue
		if (Address.isEqual(to, params.from) || Address.isEqual(to, zeroAddress))
			continue
		return to
	}
	return undefined
}

function earnValuePart(
	value: bigint,
	token: Address.Address | undefined,
	createAmount: CreateAmount,
): KnownEventPart {
	return token
		? { type: 'amount', value: createAmount(value, token) }
		: { type: 'number', value }
}

type CardSpendArgs = {
	payer: Address.Address
	destination: Address.Address
	token: Address.Address
	amount: bigint
	fromVault: bigint
	sharesUsed: bigint
	isPrivate: boolean
}

type RouterSpentArgs = {
	spender: Address.Address
	token: Address.Address
	used: bigint
	change: bigint
}

type RouterSpent = ParsedEvent & { args: RouterSpentArgs }

/**
 * Each card program's Zone router `Spent` in the receipt (the first one per
 * spender), keyed by the lowercased program address.
 */
function routerSpentByProgram(events: ParsedEvent[]): Map<string, RouterSpent> {
	const bySpender = new Map<string, RouterSpent>()
	for (const event of events) {
		if (event.eventName !== 'Spent') continue
		const spender = (event.args as Partial<RouterSpentArgs>).spender
		if (typeof spender !== 'string') continue
		const key = spender.toLowerCase()
		if (!bySpender.has(key)) bySpender.set(key, event as RouterSpent)
	}
	return bySpender
}

function withdrawalHopKey(
	portal: string,
	token: string,
	amount: bigint,
): string {
	return `${portal.toLowerCase()}:${token.toLowerCase()}:${amount}`
}

/**
 * The transfers a card spend moves through its program and Zone router: the
 * input in, the payment out and the change back. The card spend summary and
 * the Zone withdrawal and deposit already show them, so the receipt hides them.
 *
 * Runs in linear time over the receipt's events: the programs, routers and
 * withdrawal hops are collected into sets first, then each transfer is
 * checked against them once.
 */
function findCardSpendTransferIndices(
	events: ParsedEvent[],
	routerSpents: Map<string, RouterSpent>,
): Set<number> {
	const indices = new Set<number>()
	const hidden = new Set<string>()
	const routers = new Set<string>()
	for (const spend of events) {
		if (spend.eventName !== 'CardSpent') continue
		const program = spend.address.toLowerCase()
		hidden.add(program)
		const router = routerSpents.get(program)?.address.toLowerCase()
		if (!router) continue
		hidden.add(router)
		routers.add(router)
	}
	if (hidden.size === 0) return indices

	// The portal pays a callback withdrawal through the Zone messenger, so
	// its first hop names neither the router nor the program.
	const withdrawalHops = new Set<string>()
	if (routers.size > 0)
		for (const event of events) {
			if (event.eventName !== 'WithdrawalProcessed') continue
			const args = event.args as {
				to?: Address.Address
				token?: Address.Address
				amount?: bigint
			}
			if (!args.to || !args.token || args.amount === undefined) continue
			if (!routers.has(args.to.toLowerCase())) continue
			withdrawalHops.add(
				withdrawalHopKey(event.address, args.token, args.amount),
			)
		}

	const isHidden = (address: unknown) =>
		typeof address === 'string' && hidden.has(address.toLowerCase())
	for (const [index, event] of events.entries()) {
		if (!isTransferEvent(event)) continue
		const { from, to, amount } = event.args
		const isWithdrawalHop =
			withdrawalHops.size > 0 &&
			typeof from === 'string' &&
			withdrawalHops.has(withdrawalHopKey(from, event.address, amount))
		if (isHidden(from) || isHidden(to) || isWithdrawalHop) indices.add(index)
	}
	return indices
}

function createCardSpendSummary(
	event: ParsedEvent,
	routerSpents: Map<string, RouterSpent>,
	createAmount: CreateAmount,
): KnownEvent | null {
	if (event.eventName !== 'CardSpent') return null
	const { payer, destination, token, amount, sharesUsed, isPrivate } =
		event.args as CardSpendArgs
	const program = Address.checksum(event.address)
	const note: NonNullable<KnownEvent['note']> = [
		['Card program', { type: 'account', value: program }],
		[
			'Funding',
			{ type: 'text', value: isPrivate ? 'Private (Zone)' : 'Public' },
		],
	]
	if (sharesUsed > 0n)
		note.push(['Earn shares used', { type: 'number', value: sharesUsed }])
	const routerSpent = isPrivate
		? routerSpents.get(program.toLowerCase())
		: undefined
	if (routerSpent && routerSpent.args.change > 0n)
		note.push([
			'Change to Zone',
			{
				type: 'amount',
				value: createAmount(routerSpent.args.change, routerSpent.args.token),
			},
		])
	return {
		type: isPrivate ? 'card private spend' : 'card spend',
		parts: [
			{ type: 'action', value: 'Card Spend' },
			{ type: 'amount', value: createAmount(amount, token) },
			{ type: 'text', value: 'to' },
			{ type: 'account', value: Address.checksum(destination) },
		],
		note,
		meta: {
			...(isPrivate ? {} : { from: Address.checksum(payer) }),
			to: Address.checksum(destination),
		},
	}
}

/**
 * Sorted log indices of each distributor's BatchPushed logs, built once per
 * receipt so a receipt with many batches stays fast to summarize.
 */
const batchLogIndexCache = new WeakMap<ParsedEvent[], Map<string, number[]>>()

function batchLogIndices(
	events: ParsedEvent[],
	distributor: Address.Address,
): number[] {
	let byDistributor = batchLogIndexCache.get(events)
	if (!byDistributor) {
		byDistributor = new Map()
		for (const candidate of events) {
			if (candidate.eventName !== 'BatchPushed') continue
			const key = addressKey(candidate.address)
			const indices = byDistributor.get(key) ?? []
			indices.push(candidate.logIndex ?? 0)
			byDistributor.set(key, indices)
		}
		for (const indices of byDistributor.values()) indices.sort((a, b) => a - b)
		batchLogIndexCache.set(events, byDistributor)
	}
	return byDistributor.get(addressKey(distributor)) ?? []
}

/** The position of the first sorted index greater than `target`. */
function positionAfter(indices: number[], target: number): number {
	let low = 0
	let high = indices.length
	while (low < high) {
		const middle = (low + high) >> 1
		if (indices[middle] <= target) low = middle + 1
		else high = middle
	}
	return low
}

function createEarnReceiptSummary(
	event: ParsedEvent,
	events: ParsedEvent[],
	createAmount: CreateAmount,
	holder?: Address.Address,
): KnownEvent | null {
	const selector = event.topics[0]?.toLowerCase()
	const signature = selector ? earnEventSignatures.get(selector) : undefined
	const hasEvent = (name: string) =>
		events.some((candidate) => candidate.eventName === name)

	if (event.eventName === 'EarnDeposit') {
		const inputToken = eventAddress(event, 'inputToken')
		const inputAmount = eventBigInt(event, 'inputAmount')
		const earnShares = eventBigInt(event, 'earnShares')
		if (!inputToken || inputAmount === undefined || earnShares === undefined)
			return null
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			kind: 'mint',
			exclude: inputToken,
		})
		return {
			type: 'earn private deposit',
			parts: [
				{ type: 'action', value: 'Deposit to Earn' },
				{ type: 'amount', value: createAmount(inputAmount, inputToken) },
				{ type: 'text', value: 'for' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (event.eventName === 'EarnRedeem') {
		const outputToken = eventAddress(event, 'outputToken')
		const outputAmount = eventBigInt(event, 'outputAmount')
		const earnShares = eventBigInt(event, 'earnShares')
		if (!outputToken || outputAmount === undefined || earnShares === undefined)
			return null
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			kind: 'burn',
			exclude: outputToken,
		})
		return {
			type: 'earn private redemption',
			parts: [
				{ type: 'action', value: 'Withdraw from Earn' },
				{ type: 'amount', value: createAmount(outputAmount, outputToken) },
				{ type: 'text', value: 'using' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (
		signature === 'Deposited(address,address,uint256,uint256)' &&
		!hasEvent('EarnDeposit') &&
		!hasEvent('AssetsFunded') &&
		!hasEvent('Contributed')
	) {
		const receiver = eventAddress(event, 'receiver')
		const assets = eventBigInt(event, 'assets')
		const earnShares = eventBigInt(event, 'earnShares')
		if (!receiver || assets === undefined || earnShares === undefined)
			return null
		const asset = findEarnToken(events, {
			amount: assets,
			to: event.address,
			kind: 'transfer',
		})
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			to: receiver,
			kind: 'mint',
		})
		return {
			type: 'earn deposit',
			parts: [
				{ type: 'action', value: 'Deposit to Earn' },
				earnValuePart(assets, asset, createAmount),
				{ type: 'text', value: 'for' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (
		signature === 'Redeemed(address,address,uint256,uint256)' &&
		!hasEvent('EarnRedeem')
	) {
		const caller = eventAddress(event, 'caller')
		const receiver = eventAddress(event, 'receiver')
		const earnShares = eventBigInt(event, 'earnShares')
		const assets = eventBigInt(event, 'assets')
		if (
			!caller ||
			!receiver ||
			earnShares === undefined ||
			assets === undefined
		)
			return null
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			kind: 'burn',
		})
		const asset = findEarnToken(events, {
			amount: assets,
			to: receiver,
			kind: 'transfer',
		})
		return {
			type: 'earn redemption',
			parts: [
				{ type: 'action', value: 'Withdraw from Earn' },
				earnValuePart(assets, asset, createAmount),
				{ type: 'text', value: 'using' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (signature === 'WithdrewExact(address,address,uint256,uint256)') {
		const caller = eventAddress(event, 'caller')
		const receiver = eventAddress(event, 'receiver')
		const assets = eventBigInt(event, 'assets')
		const earnShares = eventBigInt(event, 'earnSharesBurned')
		if (
			!caller ||
			!receiver ||
			assets === undefined ||
			earnShares === undefined
		)
			return null
		const asset = findEarnToken(events, {
			amount: assets,
			to: receiver,
			kind: 'transfer',
		})
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			kind: 'burn',
		})
		if (asset) {
			const sendRecipient = findEarnSendRecipient(events, {
				amount: assets,
				from: receiver,
				token: asset,
			})
			if (sendRecipient) {
				return {
					type: 'earn send',
					parts: [
						{ type: 'action', value: 'Send' },
						{ type: 'amount', value: createAmount(assets, asset) },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: sendRecipient },
					],
					note: [['Source', { type: 'text', value: 'Earn balance' }]],
					meta: { from: receiver, to: sendRecipient },
				}
			}
		}
		return {
			type: 'earn exact withdrawal',
			parts: [
				{ type: 'action', value: 'Withdraw from Earn' },
				earnValuePart(assets, asset, createAmount),
				{ type: 'text', value: 'using' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (
		signature ===
		'VenueSharesDeposited(address,address,uint256,uint256,uint256)'
	) {
		const caller = eventAddress(event, 'caller')
		const receiver = eventAddress(event, 'receiver')
		const venueShares = eventBigInt(event, 'requestedVenueShares')
		const earnShares = eventBigInt(event, 'earnShares')
		if (
			!caller ||
			!receiver ||
			venueShares === undefined ||
			earnShares === undefined
		)
			return null
		const venue = findEarnToken(events, {
			amount: venueShares,
			from: caller,
			kind: 'transfer',
		})
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			to: receiver,
			kind: 'mint',
		})
		return {
			type: 'earn in-kind deposit',
			parts: [
				{ type: 'action', value: 'Deposit to Earn' },
				earnValuePart(venueShares, venue, createAmount),
				{ type: 'text', value: 'for' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (event.eventName === 'Funded') {
		const funder = eventAddress(event, 'funder')
		const fundedAssets = eventBigInt(event, 'fundedAssets')
		if (!funder || fundedAssets === undefined) return null
		const asset = findEarnToken(events, {
			amount: fundedAssets,
			from: funder,
		})
		return {
			type: 'earn contribution',
			parts: [
				{ type: 'action', value: 'Add Funds to Earn' },
				earnValuePart(fundedAssets, asset, createAmount),
			],
		}
	}

	if (event.eventName === 'Contributed' && !hasEvent('Funded')) {
		const assets = eventBigInt(event, 'assets')
		if (assets === undefined) return null
		const asset = findEarnToken(events, { amount: assets })
		return {
			type: 'earn contribution',
			parts: [
				{ type: 'action', value: 'Add Funds to Earn' },
				earnValuePart(assets, asset, createAmount),
			],
		}
	}

	if (event.eventName === 'AssetsFunded') {
		const earnShares = eventBigInt(event, 'earnShares')
		if (earnShares === undefined) return null
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			to: event.address,
			kind: 'mint',
		})
		return {
			type: 'earn reward funding',
			parts: [
				{ type: 'action', value: 'Add Earn Rewards' },
				earnValuePart(earnShares, earnShare, createAmount),
			],
		}
	}

	if (event.eventName === 'RootPublished') {
		const version = eventBigInt(event, 'version')
		const entitlement = eventBigInt(event, 'totalEntitlement')
		if (version === undefined || entitlement === undefined) return null
		const funded = events.find(
			(candidate) => candidate.eventName === 'AssetsFunded',
		)
		const fundedShares = funded && eventBigInt(funded, 'earnShares')
		const earnShare =
			fundedShares === undefined
				? undefined
				: findEarnToken(events, {
						amount: fundedShares,
						to: event.address,
						kind: 'mint',
					})
		return {
			type: 'earn reward root',
			parts: [
				{ type: 'action', value: 'Publish Reward Allocation' },
				{ type: 'text', value: `v${version.toString()} for` },
				earnValuePart(entitlement, earnShare, createAmount),
			],
		}
	}

	if (event.eventName === 'BatchPushed') {
		const attempted = eventBigInt(event, 'attemptedCount')
		const paid = eventBigInt(event, 'paidCount')
		const paidShares = eventBigInt(event, 'paidEarnShares')
		if (
			attempted === undefined ||
			paid === undefined ||
			paidShares === undefined
		)
			return null
		// A known distributor pays one share token; any token contract can log a
		// Transfer from it, so don't guess from the first such log.
		const knownShare = knownEarnShareOf(event.address)
		const earnShare = events.find((candidate) => {
			if (
				candidate.eventName !== 'Transfer' &&
				candidate.eventName !== 'TransferWithMemo'
			)
				return false
			if (knownShare && !Address.isEqual(candidate.address, knownShare))
				return false
			const from = eventAddress(candidate, 'from')
			return from ? Address.isEqual(from, event.address) : false
		})?.address
		// Only a known distributor paying its own share token is the holder's
		// interest: any contract can emit BatchPushed. Batch windows are only
		// needed for that case, so other receipts skip them.
		const interestTo =
			holder && earnShare && isEarnInterestPayout(event.address, earnShare)
				? holder
				: undefined
		// On an address page, show the holder's own share, not the whole batch.
		// A transaction can push several batches: only this batch's payouts,
		// logged after the previous batch, belong to it.
		const batches =
			interestTo && earnShare ? batchLogIndices(events, event.address) : []
		const position = positionAfter(batches, (event.logIndex ?? 0) - 1)
		const previousBatch = position > 0 ? batches[position - 1] : undefined
		const share =
			interestTo && earnShare
				? events.find(
						(candidate) =>
							(candidate.logIndex ?? 0) < (event.logIndex ?? 0) &&
							(previousBatch === undefined ||
								(candidate.logIndex ?? 0) > previousBatch) &&
							(candidate.eventName === 'Transfer' ||
								candidate.eventName === 'TransferWithMemo') &&
							Address.isEqual(candidate.address, earnShare) &&
							Address.isEqual(
								eventAddress(candidate, 'from') ?? zeroAddress,
								event.address,
							) &&
							Address.isEqual(
								eventAddress(candidate, 'to') ?? zeroAddress,
								interestTo,
							),
					)
				: undefined
		const shareAmount = share ? eventBigInt(share, 'amount') : undefined
		// The holder was paid in another batch of this transaction: that batch
		// already shows their interest, so this one adds nothing for them. A
		// payout belongs to the first batch logged after it; one outside every
		// batch's window belongs to none and hides nothing.
		const paidElsewhere =
			interestTo &&
			earnShare &&
			shareAmount === undefined &&
			events.some((candidate) => {
				if (
					(candidate.eventName !== 'Transfer' &&
						candidate.eventName !== 'TransferWithMemo') ||
					!Address.isEqual(candidate.address, earnShare) ||
					!Address.isEqual(
						eventAddress(candidate, 'from') ?? zeroAddress,
						event.address,
					) ||
					!Address.isEqual(
						eventAddress(candidate, 'to') ?? zeroAddress,
						interestTo,
					)
				)
					return false
				const owner = batches[positionAfter(batches, candidate.logIndex ?? 0)]
				return owner !== undefined && owner !== (event.logIndex ?? 0)
			})
		if (paidElsewhere) return null
		if (interestTo && earnShare && shareAmount !== undefined)
			return {
				type: 'earn interest',
				parts: [
					{ type: 'action', value: 'Earn Interest' },
					{ type: 'amount', value: createAmount(shareAmount, earnShare) },
				],
				note: [['Source', { type: 'text', value: 'Daily Earn rewards' }]],
				meta: { from: event.address, to: interestTo },
			}
		return {
			type: 'earn reward distribution',
			parts: [
				{ type: 'action', value: 'Distribute Earn Rewards' },
				earnValuePart(paidShares, earnShare, createAmount),
				{
					type: 'text',
					value: `to ${paid.toString()} of ${attempted.toString()} recipients`,
				},
			],
		}
	}

	if (event.eventName === 'RewardClaimed') {
		const recipient = eventAddress(event, 'recipient')
		const amount = eventBigInt(event, 'amount')
		if (!recipient || amount === undefined) return null
		const earnShare = findEarnToken(events, {
			amount,
			to: recipient,
			kind: 'transfer',
		})
		return {
			type: 'earn reward claim',
			parts: [
				{ type: 'action', value: 'Claim Earn Rewards' },
				earnValuePart(amount, earnShare, createAmount),
				{ type: 'text', value: 'to' },
				{ type: 'account', value: recipient },
			],
		}
	}

	if (event.eventName === 'RedeemRequested' && 'requester' in event.args) {
		const receiver = eventAddress(event, 'receiver')
		const earnShares = eventBigInt(event, 'earnShares')
		if (!receiver || earnShares === undefined) return null
		const earnShare = findEarnToken(events, {
			amount: earnShares,
			kind: 'burn',
		})
		return {
			type: 'earn async redemption request',
			parts: [
				{ type: 'action', value: 'Withdraw from Earn' },
				{ type: 'action', value: 'Requested' },
				earnValuePart(earnShares, earnShare, createAmount),
				{ type: 'text', value: 'for' },
				{ type: 'account', value: receiver },
			],
		}
	}

	if (event.eventName === 'RedeemFinalized') {
		const receiver = eventAddress(event, 'receiver')
		const asset = eventAddress(event, 'asset')
		const assets = eventBigInt(event, 'assets')
		if (!receiver || !asset || assets === undefined) return null
		return {
			type: 'earn async redemption finalized',
			parts: [
				{ type: 'action', value: 'Withdraw from Earn' },
				{ type: 'action', value: 'Completed' },
				{ type: 'amount', value: createAmount(assets, asset) },
				{ type: 'text', value: 'to' },
				{ type: 'account', value: receiver },
			],
		}
	}

	if (event.eventName === 'RedeemCancelled') {
		const receiver = eventAddress(event, 'receiver')
		const earnShares = eventBigInt(event, 'earnShares')
		if (!receiver || earnShares === undefined) return null
		return {
			type: 'earn async redemption cancelled',
			parts: [
				{ type: 'action', value: 'Withdraw from Earn' },
				{ type: 'action', value: 'Cancelled' },
				{ type: 'number', value: earnShares },
				{ type: 'text', value: 'for' },
				{ type: 'account', value: receiver },
			],
		}
	}

	if (event.eventName === 'EngineMigrated') {
		const oldEngine = eventAddress(event, 'oldEngine')
		const newEngine = eventAddress(event, 'newEngine')
		const assetsMoved = eventBigInt(event, 'assetsMoved')
		if (!oldEngine || !newEngine || assetsMoved === undefined) return null
		return {
			type: 'earn engine migration',
			parts: [
				{ type: 'action', value: 'Migrate Earn Strategy' },
				{ type: 'number', value: assetsMoved },
			],
			note: [
				['From', { type: 'account', value: oldEngine }],
				['To', { type: 'account', value: newEngine }],
			],
		}
	}

	return null
}
const FEE_MANAGER = Addresses.feeManager
const RECEIVE_POLICY_GUARD = Address.from(
	'0xB10C000000000000000000000000000000000000',
)
const STABLECOIN_EXCHANGE = Addresses.stablecoinDex

/**
 * TIP-20 tokens live under a 12-byte address prefix, far too long for a
 * deployed contract's address to be ground to, so their logs are genuine.
 */
export function isTip20Token(address: string): boolean {
	return address.toLowerCase().startsWith('0x20c000000000000000000000')
}
export const STREAM_CHANNEL = '0x9d136eEa063eDE5418A6BC7bEafF009bBb6CFa70'
export const STREAM_CHANNELS = [
	STREAM_CHANNEL,
	'0xe1c4d3dce17bc111181ddf716f75bae49e61a336',
] as const

export function isStreamChannelAddress(address: Address.Address): boolean {
	return STREAM_CHANNELS.some((streamChannel) =>
		Address.isEqual(address, streamChannel),
	)
}
const KNOWN_ZONES: ReadonlyMap<Address.Address, { name: string }> = new Map([
	[
		Address.from('0x7069DeC4E64Fd07334A0933eDe836C17259c9B23'),
		{ name: 'Zone A' },
	],
	[
		Address.from('0x3F5296303400B56271b476F5A0B9cBF74350D6Ac'),
		{ name: 'Zone B' },
	],
	[
		Address.from('0x59831A17340EE14FE136d751EfbeA8b630470fD2'),
		{ name: 'Zone E' },
	],
])

const ZONE_EVENT_NAMES = new Set(
	[...Abis.zoneFactory, ...Abis.zonePortal, ...Abis.zoneOutbox]
		.filter((item) => item.type === 'event')
		.map((item) => item.name),
)
const ZONE_PORTAL_EVENT_NAMES = new Set(
	Abis.zonePortal
		.filter((item) => item.type === 'event')
		.map((item) => item.name),
)

function createZoneDepositTransferKey(params: {
	sender: Address.Address
	portal: Address.Address
	token: Address.Address
	amount: bigint
}): string {
	return `zone-deposit:${params.sender.toLowerCase()}:${params.portal.toLowerCase()}:${params.token.toLowerCase()}:${params.amount}`
}

function createZoneWithdrawalTransferKey(params: {
	portal: Address.Address
	recipient: Address.Address
	token: Address.Address
	amount: bigint
}): string {
	return `zone-withdrawal:${params.portal.toLowerCase()}:${params.recipient.toLowerCase()}:${params.token.toLowerCase()}:${params.amount}`
}

export type Authorization = {
	address: Address.Address
	chainId: number
	nonce: number
}

export function parseAuthorizationEvents(
	authorizationList: readonly Authorization[] | undefined,
): KnownEvent[] {
	if (!authorizationList || authorizationList.length === 0) return []

	return authorizationList.map((auth) => ({
		type: 'delegate account',
		parts: [
			{ type: 'action', value: 'Delegate Account' },
			{ type: 'text', value: 'to' },
			{ type: 'account', value: auth.address },
		],
	}))
}

type FeeTransferEvent = {
	amount: bigint
	token: Address.Address
	type: 'fee transfer'
}

export function isFeeTransferEvent(
	event: KnownEvent | FeeTransferEvent,
): event is FeeTransferEvent {
	return event.type === 'fee transfer'
}

type ParsedEvent = ReturnType<typeof parseEventLogs<typeof abi>>[number]

function checksumAddress(address: string): Address.Address {
	return Address.from(address, { checksum: true })
}

function humanizeIdentifier(value: string): string {
	return value
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/^./, (character) => character.toUpperCase())
}

function formatZoneEventAction(eventName: string, zoneName: string): string {
	const transformations = [
		['Updated', 'Update'],
		['Paused', 'Pause'],
		['Resumed', 'Resume'],
		['Transferred', 'Transfer'],
		['Started', 'Start'],
		['Scheduled', 'Schedule'],
		['Claimed', 'Claim'],
		['Requested', 'Request'],
	] as const

	for (const [suffix, verb] of transformations) {
		if (!eventName.endsWith(suffix)) continue
		const subject = humanizeIdentifier(eventName.slice(0, -suffix.length))
		return `${verb} ${zoneName} ${subject}`
	}

	return `${zoneName} ${humanizeIdentifier(eventName)}`
}

function formatZoneEventArgument(value: unknown): KnownEventPart {
	if (typeof value === 'bigint' || typeof value === 'number')
		return { type: 'number', value }
	if (typeof value === 'boolean')
		return { type: 'text', value: value ? 'Yes' : 'No' }
	if (typeof value === 'string') {
		if (/^0x[\da-fA-F]{40}$/.test(value))
			return { type: 'account', value: checksumAddress(value) }
		if (/^0x[\da-fA-F]*$/.test(value))
			return { type: 'hex', value: value as Hex.Hex }
		return { type: 'text', value }
	}

	return {
		type: 'text',
		value: JSON.stringify(value, (_, item) =>
			typeof item === 'bigint' ? item.toString() : item,
		),
	}
}

function decodeClaimReceiptV1(receipt: Hex.Hex) {
	try {
		const [
			version,
			token,
			recoveryAuthority,
			originator,
			recipient,
			blockedAt,
			blockedNonce,
			blockedReason,
			kind,
			memo,
		] = decodeAbiParameters(
			[
				{ type: 'uint8' },
				{ type: 'address' },
				{ type: 'address' },
				{ type: 'address' },
				{ type: 'address' },
				{ type: 'uint64' },
				{ type: 'uint64' },
				{ type: 'uint8' },
				{ type: 'uint8' },
				{ type: 'bytes32' },
			],
			receipt,
		)
		return {
			version,
			token,
			recoveryAuthority,
			originator,
			recipient,
			blockedAt,
			blockedNonce,
			blockedReason,
			kind,
			memo,
		}
	} catch {
		return null
	}
}

function createZonePortalMetadata(events: ParsedEvent[]) {
	const zonePortals = new Map(KNOWN_ZONES)

	for (const event of events) {
		if (event.eventName === 'ZoneCreated') {
			zonePortals.set(checksumAddress(event.args.portal), {
				name: `Zone ${event.args.zoneId.toString()}`,
			})
			continue
		}

		if (
			isDeterministicZonePortalAddress(event.address) ||
			ZONE_PORTAL_EVENT_NAMES.has(event.eventName)
		) {
			const portal = checksumAddress(event.address)
			const zoneId = getZonePortalId(portal)
			zonePortals.set(portal, {
				name:
					zonePortals.get(portal)?.name ??
					(zoneId === undefined ? 'Zone' : `Zone ${zoneId}`),
			})
		}
	}

	return zonePortals
}

function createDetectors(
	createAmount: (value: bigint, token: Address.Address) => Amount,
	getTokenMetadata?: Tip20.GetTip20MetadataFn,
	mintBurnMemos?: Map<string, string>,
	viewer?: Address.Address,
	transactionSender?: Address.Address,
	getStreamChannelToken?: (
		payer: Address.Address,
		payee: Address.Address,
	) => Address.Address | undefined,
	zonePortals: ReadonlyMap<Address.Address, { name: string }> = KNOWN_ZONES,
	chainId?: number,
	getPropAmmShape?: GetPropAmmShapeFn,
	directTransferKeys: Map<string, number> = new Map(),
) {
	/**
	 * A transfer is a direct send ("Send") only when the sender signed a direct
	 * `transfer`/`transferWithMemo` call for it. Router legs, vault plumbing
	 * and other contract-initiated movements stay a neutral "Transfer".
	 */
	function isDirectTransfer(
		token: Address.Address,
		from: Address.Address,
		to: Address.Address,
		amount: bigint,
	): boolean {
		return (
			transactionSender !== undefined &&
			Address.isEqual(from, transactionSender) &&
			consumeDirectTransfer(
				directTransferKeys,
				directTransferKey(token, to, amount),
			)
		)
	}

	function isZonePortalAddress(address: Address.Address): boolean {
		return zonePortals.has(checksumAddress(address))
	}

	function getZoneName(portalAddress: Address.Address): string {
		return zonePortals.get(checksumAddress(portalAddress))?.name ?? 'Zone'
	}

	return {
		propAmm(
			event: ParsedEvent,
			events?: readonly Log<bigint, number, boolean, AbiEvent>[],
		) {
			const selector = event.topics[0]?.toLowerCase()
			if (
				selector === propAmmPostedSelector ||
				selector === propAmmRefilledSelector
			) {
				// Only listed venues: anyone can emit these events, and the pair's
				// tokens come from the listing.
				const { pairIndex } = event.args as { pairIndex: number }
				const pair = findPropAmmV2Pair(chainId, event.address, pairIndex)
				if (!pair) return null
				const token = (address: Address.Address) => ({
					address,
					symbol: getTokenMetadata?.(address)?.symbol,
				})
				const base = token(pair.base)
				const quote = token(pair.quote)

				if (selector === propAmmRefilledSelector) {
					const { bids, asks } = event.args as { bids: boolean; asks: boolean }
					const sides = bids && asks ? 'Bids and Asks' : bids ? 'Bids' : 'Asks'
					return {
						type: 'propamm refill',
						parts: [
							{ type: 'action', value: `propAMM Refill ${sides}` },
							{ type: 'token', value: base },
							{ type: 'text', value: '/' },
							{ type: 'token', value: quote },
						],
					}
				}

				// The maker's quote reads as a two-sided order: the shape's ladder
				// around the mid, scaled by width and depth and widened per side.
				const word = decodeHotWord(
					BigInt((event.args as { hotWord: Hex.Hex }).hotWord),
				)
				const shape = getPropAmmShape?.(event.address, pairIndex, word.shapeId)
				const meta: Array<[string, KnownEventPart]> = [
					['Mid', { type: 'number', value: [word.mid, 18] }],
					[
						'Valid Until',
						{ type: 'text', value: formatUnixSeconds(word.validUntil) },
					],
					['Width', { type: 'text', value: formatScale(word.widthScale) }],
					[
						'Depth Scale',
						{ type: 'text', value: formatScale(word.depthScale) },
					],
					['Shape', { type: 'text', value: `#${word.shapeId}` }],
					['Sequence', { type: 'number', value: word.seq }],
				]

				// Without the shape only the mid and the widens are known.
				if (!shape) {
					const widen = (off: boolean, value: number) =>
						({
							type: 'text',
							value: off
								? 'off'
								: `shape #${word.shapeId} ladder + ${formatBps(value / 10)} widen`,
						}) as const
					return {
						type: 'propamm quote',
						parts: [
							{ type: 'action', value: 'propAMM Quote' },
							{ type: 'token', value: base },
							{ type: 'text', value: 'around mid' },
							{ type: 'number', value: [word.mid, 18] },
							{ type: 'token', value: quote },
						],
						note: [
							['Bid', widen(word.bidsOff, word.bidWiden)],
							['Ask', widen(word.asksOff, word.askWiden)],
							...meta,
						],
					}
				}

				const bid = word.bidsOff
					? undefined
					: propAmmQuoteSide(shape.bids, shape.sizeUnit, word, true)
				const ask = word.asksOff
					? undefined
					: propAmmQuoteSide(shape.asks, shape.sizeUnit, word, false)
				const sidePart = (label: string, side: typeof bid): KnownEventPart[] =>
					side
						? [
								{ type: 'text', value: label },
								{ type: 'number', value: [side.price, 18] },
							]
						: [{ type: 'text', value: `${label} off` }]
				const sideNote = (
					side: typeof bid,
					sign: '-' | '+',
				): KnownEventPart => ({
					type: 'text',
					value: side
						? [
								`mid ${sign} ${formatBps(side.bps)}`,
								side.widenBps ? `incl. ${formatBps(side.widenBps)} widen` : '',
								`${side.levels} level${side.levels === 1 ? '' : 's'}`,
							]
								.filter(Boolean)
								.join(', ')
						: 'off',
				})
				const note: Array<[string, KnownEventPart]> = [
					['Bid', sideNote(bid, '-')],
				]
				if (bid)
					note.push([
						'Bid Size',
						{ type: 'amount', value: createAmount(bid.depth, pair.base) },
					])
				note.push(['Ask', sideNote(ask, '+')])
				if (ask)
					note.push([
						'Ask Size',
						{ type: 'amount', value: createAmount(ask.depth, pair.base) },
					])
				return {
					type: 'propamm quote',
					parts: [
						{ type: 'action', value: 'propAMM Quote' },
						{ type: 'token', value: base },
						...sidePart('Bid', bid),
						...sidePart('/ Ask', ask),
						{ type: 'token', value: quote },
					],
					note: [...note, ...meta],
				}
			}
			if (selector === propAmmFillSelector) {
				const { amountIn, amountOut } = event.args as PropAmmFillArgs
				const { input, output } = findPropAmmFillTransfers(event, events ?? [])
				const tokenIn = input?.token
				const tokenOut = output?.token
				// Without its settlement transfers the swap can't be described, and
				// a bare swap would replace the transaction's other events.
				if (!tokenIn || !tokenOut) return null
				return {
					type: 'propamm swap',
					parts: [
						{ type: 'action', value: 'propAMM Swap' },
						{ type: 'amount', value: createAmount(amountIn, tokenIn) },
						{ type: 'text', value: 'for' },
						{ type: 'amount', value: createAmount(amountOut, tokenOut) },
					],
				}
			}
			if (selector !== propAmmTradeSelector) return null
			const { tokenIn, tokenOut, amountIn, amountOut } = event.args as {
				tokenIn: Address.Address
				tokenOut: Address.Address
				amountIn: bigint
				amountOut: bigint
			}

			return {
				type: 'propamm swap',
				parts: [
					{ type: 'action', value: 'Swap' },
					{ type: 'amount', value: createAmount(amountIn, tokenIn) },
					{ type: 'text', value: 'for' },
					{ type: 'amount', value: createAmount(amountOut, tokenOut) },
				],
				note: [['Venue', { type: 'text', value: 'propAMM' }]],
			}
		},
		earn(event: ParsedEvent) {
			const selector = event.topics[0]?.toLowerCase()
			if (!selector) return null
			const action = earnEventActions.get(selector)
			if (!action) return null

			return {
				type: 'earn event',
				parts: [{ type: 'action', value: action }],
			}
		},
		zone(event: ParsedEvent) {
			const { eventName, args, address } = event

			if (eventName === 'Approval' && isZonePortalAddress(args.spender)) {
				return null
			}

			if (eventName === 'Transfer' || eventName === 'TransferWithMemo') {
				if (
					isZonePortalAddress(args.to) &&
					!Address.isEqual(args.from, zeroAddress)
				) {
					const zoneName = getZoneName(args.to)
					return {
						type: 'zone deposit',
						parts: [
							{ type: 'action', value: `Deposit to ${zoneName}` },
							{
								type: 'amount',
								value: createAmount(args.amount, address),
							},
						],
						meta: { from: args.from, to: args.to },
					}
				}

				if (
					isZonePortalAddress(args.from) &&
					!Address.isEqual(args.to, zeroAddress) &&
					!Address.isEqual(args.to, Addresses.zoneMessenger)
				) {
					const zoneName = getZoneName(args.from)
					return {
						type: 'zone withdrawal',
						parts: [
							{ type: 'action', value: `Withdraw from ${zoneName}` },
							{
								type: 'amount',
								value: createAmount(args.amount, address),
							},
							{ type: 'text', value: 'to' },
							{ type: 'account', value: args.to },
						],
						meta: { from: args.from, to: args.to },
					}
				}
			}

			if (eventName === 'DepositMade') {
				const zoneName = getZoneName(address)
				const action =
					'to' in args ? `Deposit to ${zoneName}` : 'Private Zone Deposit'
				const memo =
					'memo' in args ? decodeMemoForDisplay(args.memo) : undefined
				const note: NonNullable<KnownEvent['note']> = []

				if (args.fee > 0n) {
					note.push([
						'Fee',
						{ type: 'amount', value: createAmount(args.fee, args.token) },
					])
				}
				if (memo) note.push(['Memo', { type: 'text', value: memo }])

				const recipientParts: KnownEvent['parts'] =
					'to' in args
						? [
								{ type: 'text', value: 'for' },
								{ type: 'account', value: args.to },
							]
						: []

				return {
					type: 'zone deposit',
					parts: [
						{ type: 'action', value: action },
						{ type: 'amount', value: createAmount(args.netAmount, args.token) },
						...recipientParts,
					],
					note: note.length > 0 ? note : undefined,
					meta: { from: args.sender, to: address },
				}
			}

			if (eventName === 'EncryptedDepositMade') {
				const zoneName = getZoneName(address)
				const note: NonNullable<KnownEvent['note']> = []

				if (args.fee > 0n) {
					note.push([
						'Fee',
						{ type: 'amount', value: createAmount(args.fee, args.token) },
					])
				}
				note.push(['Key Index', { type: 'number', value: args.keyIndex }])

				return {
					type: 'zone encrypted deposit',
					parts: [
						{ type: 'action', value: `Encrypted Deposit to ${zoneName}` },
						{ type: 'amount', value: createAmount(args.netAmount, args.token) },
					],
					note: note.length > 0 ? note : undefined,
					meta: { from: args.sender, to: address },
				}
			}

			if (eventName === 'BatchSubmitted') {
				const note: NonNullable<KnownEvent['note']> = [
					['Batch Index', { type: 'number', value: args.withdrawalBatchIndex }],
					[
						'Processed Deposits',
						{ type: 'hex', value: args.nextProcessedDepositQueueHash },
					],
					['Next Block', { type: 'hex', value: args.nextBlockHash }],
					zoneBatchWithdrawalNote(args.withdrawalQueueHash),
				]
				if ('withdrawalQueueIndex' in args) {
					if (args.withdrawalQueueHash !== zeroHash)
						note.splice(1, 0, [
							'Withdrawal Queue Index',
							{ type: 'number', value: args.withdrawalQueueIndex },
						])
					note.push([
						'Last Processed Deposit',
						{ type: 'number', value: args.lastProcessedDepositNumber },
					])
				}

				return {
					type: 'zone batch submitted',
					parts: [{ type: 'action', value: 'Submit Zone Batch' }],
					note,
					meta: {
						zoneBatch: {
							portal: address,
							nextBlockHash: args.nextBlockHash,
							nextProcessedDepositQueueHash: args.nextProcessedDepositQueueHash,
							withdrawalQueueHash: args.withdrawalQueueHash,
						},
					},
					evidence: [
						{ kind: 'log', address, index: event.logIndex ?? undefined },
					],
				}
			}

			if (eventName === 'WithdrawalProcessed') {
				const zoneName = getZoneName(address)
				const action =
					'senderTag' in args
						? 'Private Zone Withdrawal'
						: `Withdraw from ${zoneName}`
				const note: NonNullable<KnownEvent['note']> = []
				if (!args.callbackSuccess) {
					note.push(['Callback', { type: 'text', value: 'Failed' }])
				}

				return {
					type: 'zone withdrawal',
					parts: [
						{ type: 'action', value: action },
						{ type: 'amount', value: createAmount(args.amount, args.token) },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: args.to },
					],
					note: note.length > 0 ? note : undefined,
					meta: { from: address, to: args.to },
				}
			}

			if (eventName === 'BounceBack') {
				const zoneName = getZoneName(address)
				return {
					type: 'zone bounce back',
					parts: [
						{ type: 'action', value: `Bounce Back from ${zoneName}` },
						{ type: 'amount', value: createAmount(args.amount, args.token) },
						{ type: 'text', value: 'for' },
						{ type: 'account', value: args.fallbackRecipient },
					],
					meta: { from: address, to: args.fallbackRecipient },
				}
			}

			if (eventName === 'ZoneCreated') {
				const note: NonNullable<KnownEvent['note']> = [
					[
						'Initial Token',
						{ type: 'token', value: { address: args.initialToken } },
					],
					['Verifier', { type: 'account', value: args.verifier }],
				]
				if ('messenger' in args) {
					note.unshift(
						['Messenger', { type: 'account', value: args.messenger }],
						['Sequencer', { type: 'account', value: args.sequencer }],
					)
				} else {
					note.unshift(
						...args.sequencers.map(
							(sequencer, index): [string, KnownEventPart] => [
								`Sequencer ${index + 1}`,
								{ type: 'account', value: sequencer },
							],
						),
					)
				}

				return {
					type: 'zone created',
					parts: [
						{ type: 'action', value: 'Create Zone' },
						{ type: 'text', value: `#${args.zoneId}` },
						{ type: 'text', value: 'at' },
						{ type: 'account', value: args.portal },
					],
					note,
					meta: { from: address, to: args.portal },
				}
			}

			if (eventName === 'TokenEnabled') {
				const zoneName = getZoneName(address)
				return {
					type: 'zone token enabled',
					parts: [
						{ type: 'action', value: `Enable ${zoneName} Token` },
						{
							type: 'token',
							value: { address: args.token, symbol: args.symbol },
						},
					],
					note: [
						['Name', { type: 'text', value: args.name }],
						['Currency', { type: 'text', value: args.currency }],
					],
					meta: { from: address, to: args.token },
				}
			}

			if (eventName === 'SequencerTransferred') {
				const zoneName = getZoneName(address)
				return {
					type: 'zone sequencer transferred',
					parts: [
						{ type: 'action', value: `Transfer ${zoneName} Sequencer` },
						{ type: 'account', value: args.newSequencer },
					],
					note: [
						['Previous', { type: 'account', value: args.previousSequencer }],
					],
					meta: { from: address, to: args.newSequencer },
				}
			}

			if (ZONE_EVENT_NAMES.has(eventName)) {
				const zoneName = isZonePortalAddress(address)
					? getZoneName(address)
					: 'Zone'
				const note = Object.entries(args).map(
					([name, value]): [string, KnownEventPart] => [
						humanizeIdentifier(name),
						formatZoneEventArgument(value),
					],
				)

				return {
					type: `zone ${eventName
						.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
						.toLowerCase()}`,
					parts: [
						{
							type: 'action',
							value: formatZoneEventAction(eventName, zoneName),
						},
					],
					note: note.length > 0 ? note : undefined,
				}
			}

			return null
		},

		tip20(event: ParsedEvent) {
			const { eventName, args, address } = event

			if (eventName === 'Transfer' || eventName === 'TransferWithMemo') {
				const isFeeTransfer =
					Address.isEqual(args.to, FEE_MANAGER) &&
					!Address.isEqual(args.from, zeroAddress)
				const isMppPayment = 'memo' in args && isMppAttributionMemo(args.memo)

				if (isFeeTransfer) {
					// When viewer mode is active, let feePayer detector handle fee transfers
					// involving the viewer as the payer
					if (viewer && Address.isEqual(args.from, viewer)) {
						return null
					}
					return {
						type: 'fee transfer',
						amount: args.amount,
						token: address,
					}
				}

				return {
					type: 'send',
					note: 'memo' in args ? decodeMemoForDisplay(args.memo) : undefined,
					parts: [
						{
							type: 'action',
							value: isMppPayment
								? 'MPP Payment'
								: VirtualAddress.validate(args.from)
									? 'Forward'
									: isDirectTransfer(address, args.from, args.to, args.amount)
										? 'Send'
										: 'Transfer',
						},
						{
							type: 'amount',
							value: createAmount(args.amount, address),
						},
						{ type: 'text', value: 'to' },
						{ type: 'account', value: args.to },
					],
					meta: { from: args.from, to: args.to },
				}
			}

			if (eventName === 'Mint') {
				// Only handle TIP20 token mint, not liquidity pool mint
				if (Address.isEqual(address, FEE_MANAGER) || !('amount' in args))
					return null

				const { amount, to } = args as { amount: bigint; to: Address.Address }
				const mintKey = `mint:${address}:${amount}:${to}`
				const memo = mintBurnMemos?.get(mintKey)

				return {
					type: 'mint',
					note: memo,
					parts: [
						{
							type: 'action',
							value: 'Mint',
						},
						{
							type: 'amount',
							value: createAmount(amount, address),
						},
						{ type: 'text', value: 'to' },
						{ type: 'account', value: to },
					],
					meta: { from: transactionSender, to },
				}
			}

			if (eventName === 'Burn') {
				if (!('amount' in args)) return null

				const { amount, from } = args as {
					amount: bigint
					from: Address.Address
				}
				const burnKey = `burn:${address}:${amount}:${from}`
				const memo = mintBurnMemos?.get(burnKey)

				return {
					type: 'burn',
					note: memo,
					parts: [
						{ type: 'action', value: 'Burn' },
						{
							type: 'amount',
							value: createAmount(amount, address),
						},
						{ type: 'text', value: 'from' },
						{ type: 'account', value: from },
					],
				}
			}

			if (eventName === 'BurnAt')
				return {
					type: 'burn at',
					parts: [
						{ type: 'action', value: 'Admin Burn' },
						{ type: 'amount', value: createAmount(args.amount, address) },
						{ type: 'text', value: 'from' },
						{ type: 'account', value: args.from },
					],
				}

			if (eventName === 'RoleMembershipUpdated')
				return {
					type: args.hasRole ? 'grant role' : 'revoke role',
					parts: [
						{
							type: 'action',
							value: args.hasRole ? 'Grant Role' : 'Revoke Role',
						},
						{ type: 'role', value: args.role },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: args.account },
					],
				}

			if (eventName === 'PauseStateUpdate')
				return {
					type: args.isPaused ? 'pause' : 'unpause',
					parts: [
						{
							type: 'action',
							value: args.isPaused ? 'Pause Transfers' : 'Resume Transfers',
						},
						{ type: 'text', value: 'for' },
						{ type: 'token', value: { address } },
					],
				}

			if (eventName === 'SupplyCapUpdate') {
				const metadata = getTokenMetadata?.(address)
				return {
					type: 'supply cap update',
					parts: [
						{ type: 'action', value: 'Update Supply Cap' },
						{ type: 'text', value: 'for' },
						{
							type: 'token',
							value: { address, symbol: metadata?.symbol },
						},
					],
					note: [
						[
							'New',
							{
								type: 'number',
								value:
									metadata?.decimals === undefined
										? args.newSupplyCap
										: [args.newSupplyCap, metadata.decimals],
							},
						],
					],
				}
			}

			if (eventName === 'RewardRecipientSet')
				return {
					type: 'reward recipient set',
					parts: [
						{ type: 'action', value: 'Set Reward Recipient' },
						{ type: 'account', value: args.recipient },
						{ type: 'text', value: 'for holder' },
						{ type: 'account', value: args.holder },
					],
				}

			if (eventName === 'Approval')
				return {
					type: 'approval',
					parts: [
						{ type: 'action', value: 'Approve' },
						{
							type: 'amount',
							value: createAmount(args.amount, address),
						},
						{ type: 'text', value: 'for spender' },
						{ type: 'account', value: args.spender },
					],
				}

			if (eventName === 'BurnBlocked')
				return {
					type: 'burn blocked',
					parts: [
						{ type: 'action', value: 'Burn Blocked Funds' },
						{
							type: 'amount',
							value: createAmount(args.amount, address),
						},
						{ type: 'text', value: 'from' },
						{ type: 'account', value: args.from },
					],
				}

			if (eventName === 'TransferPolicyUpdate')
				return {
					type: 'transfer policy update',
					parts: [
						{ type: 'action', value: 'Update Transfer Policy' },
						{ type: 'text', value: `#${args.newPolicyId}` },
						{ type: 'text', value: 'for' },
						{ type: 'token', value: { address } },
					],
					note: [['Updater', { type: 'account', value: args.updater }]],
				}

			if (eventName === 'NextQuoteTokenSet') {
				const metadata = getTokenMetadata?.(address)
				return {
					type: 'next quote token set',
					parts: [
						{ type: 'action', value: 'Set Next Quote Token' },
						{ type: 'token', value: { address: args.nextQuoteToken } },
						{ type: 'text', value: 'for' },
						{
							type: 'token',
							value: { address, symbol: metadata?.symbol },
						},
					],
					note: [['Updater', { type: 'account', value: args.updater }]],
				}
			}

			if (eventName === 'QuoteTokenUpdate') {
				const metadata = getTokenMetadata?.(address)
				return {
					type: 'quote token update',
					parts: [
						{ type: 'action', value: 'Update Quote Token' },
						{ type: 'token', value: { address: args.newQuoteToken } },
						{ type: 'text', value: 'for' },
						{
							type: 'token',
							value: { address, symbol: metadata?.symbol },
						},
					],
					note: [['Updater', { type: 'account', value: args.updater }]],
				}
			}

			if (eventName === 'RoleAdminUpdated')
				return {
					type: 'role admin updated',
					parts: [
						{ type: 'action', value: 'Update Role Admin' },
						{ type: 'role', value: args.role },
						{ type: 'text', value: 'to' },
						{ type: 'role', value: args.newAdminRole },
					],
					note: [['Sender', { type: 'account', value: args.sender }]],
				}

			return null
		},

		tip20Factory(event: ParsedEvent) {
			const { eventName, args } = event

			if (
				eventName === 'TokenCreated' &&
				Address.isEqual(event.address, Addresses.tip20Factory)
			)
				return {
					type: 'create token',
					parts: [
						{ type: 'action', value: 'Create Token' },
						{
							type: 'token',
							value: { address: args.token, symbol: args.symbol },
						},
					],
				}

			return null
		},

		stablecoinDex(event: ParsedEvent) {
			const { eventName, args } = event

			if (eventName === 'OrderPlaced') {
				// OrderPlaced now includes flip orders (isFlipOrder field)
				const isFlip = 'isFlipOrder' in args && args.isFlipOrder
				const actionPrefix = isFlip ? 'Flip' : 'Limit'
				return {
					type: isFlip ? 'flip order placed' : 'order placed',
					parts: [
						{
							type: 'action',
							value: `${actionPrefix} ${args.isBid ? 'Buy' : 'Sell'}`,
						},
						{
							type: 'amount',
							value: createAmount(args.amount, args.token),
						},
						{ type: 'text', value: 'at tick' },
						{ type: 'tick', value: args.tick },
					],
				}
			}

			if (eventName === 'OrderFlipped')
				return {
					type: 'order flipped',
					parts: [
						{
							type: 'action',
							value: `Flip ${args.isBid ? 'Buy' : 'Sell'}`,
						},
						{
							type: 'amount',
							value: createAmount(args.amount, args.token),
						},
						{ type: 'text', value: 'at tick' },
						{ type: 'tick', value: args.tick },
					],
					note: [
						['Flip Tick', { type: 'tick', value: args.flipTick }],
						['Order ID', { type: 'number', value: args.orderId }],
					],
				}

			if (eventName === 'OrderFilled')
				return {
					type: 'order filled',
					parts: [
						{
							type: 'action',
							value: args.partialFill ? 'Partial Fill' : 'Complete Fill',
						},
						{ type: 'text', value: String(args.amountFilled) },
					],
				}

			if (eventName === 'OrderCancelled')
				return {
					type: 'order cancelled',
					parts: [{ type: 'action', value: 'Cancel Order' }],
				}

			if (eventName === 'PairCreated')
				return {
					type: 'create pair',
					parts: [
						{ type: 'action', value: 'Create Pair' },
						{ type: 'token', value: { address: args.base } },
						{ type: 'text', value: '/' },
						{ type: 'token', value: { address: args.quote } },
					],
				}

			return null
		},

		receivePolicyGuard(event: ParsedEvent) {
			const { eventName, args } = event

			if (eventName === 'TransferBlocked') {
				const receipt = decodeClaimReceiptV1(args.receipt)
				const originator = receipt?.originator ?? args.receiver
				const recipient = receipt?.recipient ?? args.receiver

				return {
					type: 'transfer blocked',
					parts: [
						{ type: 'action', value: 'Send Blocked' },
						{ type: 'amount', value: createAmount(args.amount, args.token) },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: recipient },
					],
					meta: { from: originator, to: recipient },
				}
			}

			if (eventName === 'ReceiptClaimed')
				return {
					type: 'receipt claimed',
					parts: [
						{ type: 'action', value: 'Claim Blocked Transfer' },
						{ type: 'amount', value: createAmount(args.amount, args.token) },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: args.to },
					],
					note: [
						['Receiver', { type: 'account', value: args.receiver }],
						['Originator', { type: 'account', value: args.originator }],
						['Recipient', { type: 'account', value: args.recipient }],
						[
							'Recovery Authority',
							{ type: 'account', value: args.recoveryAuthority },
						],
						['Caller', { type: 'account', value: args.caller }],
						['Receipt Version', { type: 'number', value: args.receiptVersion }],
						['Blocked Nonce', { type: 'number', value: args.blockedNonce }],
					],
				}

			if (eventName === 'ReceiptBurned')
				return {
					type: 'receipt burned',
					parts: [
						{ type: 'action', value: 'Burn Blocked Transfer' },
						{ type: 'amount', value: createAmount(args.amount, args.token) },
						{ type: 'text', value: 'for' },
						{ type: 'account', value: args.receiver },
					],
					note: [
						['Originator', { type: 'account', value: args.originator }],
						['Recipient', { type: 'account', value: args.recipient }],
						[
							'Recovery Authority',
							{ type: 'account', value: args.recoveryAuthority },
						],
						['Caller', { type: 'account', value: args.caller }],
						['Receipt Version', { type: 'number', value: args.receiptVersion }],
						['Blocked Nonce', { type: 'number', value: args.blockedNonce }],
					],
				}

			return null
		},

		tip403Registry(event: ParsedEvent) {
			const { eventName, args } = event

			if (eventName === 'WhitelistUpdated')
				return {
					type: 'whitelist',
					parts: [
						{ type: 'action', value: args.allowed ? 'Allow' : 'Disallow' },
						{ type: 'account', value: args.account },
						{ type: 'text', value: 'on Policy' },
						{ type: 'text', value: `#${args.policyId}` },
					],
				}

			if (eventName === 'BlacklistUpdated')
				return {
					type: 'blacklist',
					parts: [
						{ type: 'action', value: args.restricted ? 'Block' : 'Unblock' },
						{ type: 'account', value: args.account },
						{ type: 'text', value: 'on Policy' },
						{ type: 'text', value: `#${args.policyId}` },
					],
				}

			if (eventName === 'PolicyAdminUpdated')
				return {
					type: 'policy admin updated',
					parts: [
						{ type: 'action', value: 'Change Policy Admin' },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: args.admin },
						{ type: 'text', value: 'on Policy' },
						{ type: 'text', value: `#${args.policyId}` },
					],
					note: [
						// ['Registry', { type: 'account', value: TODO }],
						['Updater', { type: 'account', value: args.updater }],
					],
				}

			if (eventName === 'PolicyCreated')
				return {
					type: 'policy created',
					parts: [
						{ type: 'action', value: 'Create Policy' },
						{ type: 'text', value: `#${args.policyId}` },
					],
				}

			return null
		},

		feeManager(event: ParsedEvent) {
			const { eventName, args } = event

			if (eventName === 'UserTokenSet') {
				const metadata = getTokenMetadata?.(args.token)
				return {
					type: 'user token set',
					parts: [
						{ type: 'action', value: 'Set Fee Token' },
						{
							type: 'token',
							value: { address: args.token, symbol: metadata?.symbol },
						},
						{ type: 'text', value: 'for' },
						{ type: 'account', value: args.user },
					],
				}
			}

			if (eventName === 'ValidatorTokenSet') {
				const metadata = getTokenMetadata?.(args.token)
				return {
					type: 'validator token set',
					parts: [
						{ type: 'action', value: 'Set Fee Token' },
						{
							type: 'token',
							value: { address: args.token, symbol: metadata?.symbol },
						},
						{ type: 'text', value: 'for' },
						{ type: 'account', value: args.validator },
					],
				}
			}

			return null
		},

		nonce(event: ParsedEvent) {
			const { eventName, args } = event

			if (eventName === 'NonceIncremented')
				return {
					type: 'nonce incremented',
					parts: [
						{ type: 'action', value: 'Increment Nonce' },
						{ type: 'account', value: args.account },
					],
					note: [
						['Key', { type: 'text', value: String(args.nonceKey) }],
						['New Nonce', { type: 'text', value: String(args.newNonce) }],
					],
				}

			return null
		},

		accountKeychain(event: ParsedEvent) {
			const { eventName, args } = event

			if (eventName === 'KeyAuthorized')
				return {
					type: 'key authorized',
					parts: [
						{ type: 'action', value: 'Add Access Key' },
						{ type: 'account', value: args.publicKey },
						{ type: 'text', value: 'for' },
						{ type: 'account', value: args.account },
					],
				}

			if (eventName === 'KeyRevoked')
				return {
					type: 'key revoked',
					parts: [
						{ type: 'action', value: 'Revoke Access Key' },
						{ type: 'account', value: args.publicKey },
						{ type: 'text', value: 'for' },
						{ type: 'account', value: args.account },
					],
				}

			if (eventName === 'SpendingLimitUpdated')
				return {
					type: 'spending limit updated',
					parts: [
						{ type: 'action', value: 'Update Spending Limit' },
						{ type: 'account', value: args.publicKey },
					],
					note: [
						['Token', { type: 'token', value: { address: args.token } }],
						['New Limit', { type: 'number', value: args.newLimit }],
					],
				}

			return null
		},

		configurableAccount(event: ParsedEvent) {
			const { eventName, args, address } = event

			// Only the precompile: any contract can emit an event with these names.
			if (!Address.isEqual(address, Addresses.configurableAccount)) return null

			if (
				eventName === 'ConfigurableAccountConfigUpdated' ||
				eventName === 'AccountUpgraded'
			) {
				const upgraded = eventName === 'AccountUpgraded'
				// An upgrade installs version 1. Version 0 is the registration that
				// an account's first transaction carries.
				const version = 'version' in args ? args.version : 1n
				const registered = !upgraded && version === 0n
				const note: Array<[string, KnownEventPart]> = [
					['Version', { type: 'text', value: String(version) }],
					['Threshold', { type: 'number', value: args.threshold }],
				]
				let totalWeight = 0
				for (const { owner, weight } of args.owners) {
					totalWeight += weight
					note.push([
						`Signer (weight ${weight})`,
						{ type: 'account', value: owner },
					])
				}
				// "2 of 3 owners" holds only when each owner counts once.
				const rule =
					totalWeight === args.owners.length
						? `${args.threshold} of ${totalWeight} owners`
						: `threshold ${args.threshold} of weight ${totalWeight}`
				return {
					type: upgraded
						? 'account upgraded'
						: registered
							? 'account registered'
							: 'account config updated',
					parts: [
						{
							type: 'action',
							value: upgraded
								? 'Upgrade Account'
								: registered
									? 'Register Account'
									: 'Update Account Config',
						},
						{ type: 'account', value: args.account },
						{ type: 'text', value: `${registered ? 'as' : 'to'} ${rule}` },
					],
					note,
				}
			}

			return null
		},

		feeAmm(event: ParsedEvent) {
			const { eventName, args, address } = event

			if (eventName === 'Mint')
				return !Address.isEqual(address, FEE_MANAGER) &&
					'amountValidatorToken' in args &&
					'validatorToken' in args
					? {
							type: 'mint',
							parts: [
								{ type: 'action', value: 'Add Liquidity' },
								{
									type: 'amount',
									value: createAmount(
										args.amountValidatorToken,
										args.validatorToken,
									),
								},
							],
						}
					: null

			if (eventName === 'Burn')
				return 'amountUserToken' in args && 'amountValidatorToken' in args
					? {
							type: 'burn',
							parts: [
								{ type: 'action', value: 'Remove Liquidity' },
								{
									type: 'amount',
									value: createAmount(args.amountUserToken, args.userToken),
								},
								{ type: 'text', value: 'and' },
								{
									type: 'amount',
									value: createAmount(
										args.amountValidatorToken,
										args.validatorToken,
									),
								},
							],
						}
					: null

			if (eventName === 'RebalanceSwap')
				return {
					type: 'rebalance swap',
					parts: [
						{ type: 'action', value: 'Rebalance Swap' },
						{
							type: 'amount',
							value: createAmount(args.amountIn, args.validatorToken),
						},
						{ type: 'text', value: 'for' },
						{
							type: 'amount',
							value: createAmount(args.amountOut, args.userToken),
						},
					],
				}

			return null
		},

		streamChannel(event: ParsedEvent) {
			const { eventName, args, address } = event

			if (!isStreamChannelAddress(address)) return null

			if (eventName === 'ChannelOpened') {
				const { payer, payee, deposit, token } = args as {
					payer: Address.Address
					payee: Address.Address
					deposit: bigint
					token: Address.Address
				}

				return {
					type: 'open channel',
					parts: [
						{ type: 'action', value: 'Open Payment Channel' },
						{ type: 'amount', value: createAmount(deposit, token) },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: payee },
					],
					meta: { from: payer, to: payee },
				}
			}

			if (eventName === 'TopUp') {
				const { payer, payee, additionalDeposit } = args as {
					payer: Address.Address
					payee: Address.Address
					additionalDeposit: bigint
				}
				const token = getStreamChannelToken?.(payer, payee)

				return {
					type: 'top up channel',
					parts: [
						{ type: 'action', value: 'Add Funds to Payment Channel' },
						token
							? {
									type: 'amount',
									value: createAmount(additionalDeposit, token),
								}
							: { type: 'number', value: additionalDeposit },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: payee },
					],
					meta: { from: payer, to: payee },
				}
			}

			if (eventName === 'Settled') {
				const { payer, payee, deltaPaid } = args as {
					payer: Address.Address
					payee: Address.Address
					deltaPaid: bigint
				}
				const token = getStreamChannelToken?.(payer, payee)

				return {
					type: 'settle channel',
					parts: [
						{ type: 'action', value: 'Settle' },
						token
							? {
									type: 'amount',
									value: createAmount(deltaPaid, token),
								}
							: { type: 'number', value: deltaPaid },
						{ type: 'text', value: 'to' },
						{ type: 'account', value: payee },
					],
					meta: { from: payer, to: payee },
				}
			}

			if (eventName === 'CloseRequested') {
				const { payer, payee } = args as {
					payer: Address.Address
					payee: Address.Address
				}

				return {
					type: 'request close channel',
					parts: [
						{ type: 'action', value: 'Request Close' },
						{ type: 'text', value: 'channel with' },
						{ type: 'account', value: payee },
					],
					meta: { from: payer, to: payee },
				}
			}

			if (eventName === 'CloseRequestCancelled') {
				const { payer, payee } = args as {
					payer: Address.Address
					payee: Address.Address
				}

				return {
					type: 'cancel close channel',
					parts: [
						{ type: 'action', value: 'Cancel Close' },
						{ type: 'text', value: 'channel with' },
						{ type: 'account', value: payee },
					],
					meta: { from: payer, to: payee },
				}
			}

			if (eventName === 'ChannelClosed') {
				const { payer, payee, settledToPayee, refundedToPayer } = args as {
					payer: Address.Address
					payee: Address.Address
					settledToPayee: bigint
					refundedToPayer: bigint
				}
				const token = getStreamChannelToken?.(payer, payee)
				const paidAmount = token
					? createAmount(settledToPayee, token)
					: undefined

				return {
					type: 'close channel',
					parts: [
						{ type: 'action', value: 'Close Payment Channel' },
						{ type: 'text', value: 'Paid' },
						paidAmount
							? {
									type: 'amount',
									value: paidAmount,
								}
							: { type: 'number', value: settledToPayee },
						{ type: 'text', value: 'Refunded' },
						token
							? {
									type: 'amount',
									value: createAmount(refundedToPayer, token),
								}
							: { type: 'number', value: refundedToPayer },
					],
					meta: { from: payer, to: payee },
					totalAmount: paidAmount,
				}
			}

			if (eventName === 'ChannelExpired') {
				const { payer, payee } = args as {
					payer: Address.Address
					payee: Address.Address
				}

				return {
					type: 'channel expired',
					parts: [
						{ type: 'action', value: 'Expire Channel' },
						{ type: 'text', value: 'between' },
						{ type: 'account', value: payer },
						{ type: 'text', value: 'and' },
						{ type: 'account', value: payee },
					],
					meta: { from: payer, to: payee },
				}
			}

			return null
		},

		feePayer(event: ParsedEvent) {
			const { eventName, args, address } = event

			// Only handle transfers to FeeManager
			if (eventName !== 'Transfer' && eventName !== 'TransferWithMemo')
				return null
			if (!Address.isEqual(args.to, FEE_MANAGER)) return null
			// Avoid mints
			if (Address.isEqual(args.from, zeroAddress)) return null

			// Only trigger when viewer is the fee payer
			if (!viewer || !transactionSender) return null
			if (!Address.isEqual(args.from, viewer)) return null

			// Viewer paying their own fee
			if (Address.isEqual(args.from, transactionSender)) {
				return {
					type: 'fee transfer',
					amount: args.amount,
					token: address,
				}
			}

			// Viewer sponsoring someone else's fee
			return {
				type: 'sponsor fee',
				parts: [
					{ type: 'action', value: 'Sponsor Fee' },
					{ type: 'amount', value: createAmount(args.amount, address) },
					{ type: 'text', value: 'for' },
					{ type: 'account', value: transactionSender },
				],
				meta: { from: args.from, to: args.to },
			}
		},
	} as const satisfies Record<
		string,
		(event: ParsedEvent) => KnownEvent | FeeTransferEvent | null
	>
}

type TransferEventArgs = {
	from: Address.Address
	to: Address.Address
	amount: bigint
}

function isTransferEvent(
	event: Log<bigint, number, boolean, AbiEvent>,
): event is Log<bigint, number, boolean, AbiEvent> & {
	eventName: 'Transfer' | 'TransferWithMemo'
	args: TransferEventArgs
	address: Address.Address
} {
	return (
		(event.eventName === 'Transfer' ||
			event.eventName === 'TransferWithMemo') &&
		'args' in event &&
		typeof event.args === 'object' &&
		event.args !== null &&
		'from' in event.args &&
		'to' in event.args &&
		'amount' in event.args &&
		typeof event.args.amount === 'bigint' &&
		typeof event.address === 'string'
	)
}

type Amount = {
	currency?: string
	decimals?: number
	symbol?: string
	token: Address.Address
	value: bigint
}

type Token = {
	address: Address.Address
	symbol?: string
}

type ContractCall = {
	address: Address.Address
	input: Hex.Hex
}

/** A Stablecoin DEX book as text, such as "USDC.e/OUSD". */
export function dexPairLabel(
	pair: { base: Token; quote: Token },
	separator = '/',
): string {
	const symbol = (token: Token) =>
		token.symbol ?? HexFormatter.truncate(token.address)
	return `${symbol(pair.base)}${separator}${symbol(pair.quote)}`
}

export type KnownEventPart =
	| { type: 'account'; value: Address.Address }
	| { type: 'action'; value: string }
	| { type: 'amount'; value: Amount }
	| { type: 'contractCall'; value: ContractCall }
	| { type: 'duration'; value: number } // in seconds
	| { type: 'hex'; value: Hex.Hex }
	| {
			type: 'number'
			value: bigint | number | [value: bigint, decimals: number]
	  }
	| { type: 'role'; value: Hex.Hex }
	| { type: 'text'; value: string }
	| { type: 'tick'; value: number }
	| { type: 'token'; value: Token }
	/** A swap's route through the Stablecoin DEX, linked to its route page. */
	| { type: 'dexRoute'; value: { from: Address.Address; to: Address.Address } }
	/**
	 * The Stablecoin DEX book an order rests on. An active book links to its
	 * pair page; a retired one has none, as swaps no longer route through it.
	 */
	| {
			type: 'dexPair'
			value: { base: Token; quote: Token; active: boolean }
	  }

export interface KnownEvent {
	type: Exclude<string, FeeTransferEvent['type']>
	parts: KnownEventPart[]
	note?: string | Array<[label: string, value: KnownEventPart]>
	meta?: {
		from?: Address.Address
		to?: Address.Address
		zoneBatch?: {
			portal: Address.Address
			nextBlockHash: Hex.Hex
			nextProcessedDepositQueueHash: Hex.Hex
			withdrawalQueueHash: Hex.Hex
		}
	}
	evidence?: readonly {
		kind: 'call' | 'log'
		address: Address.Address
		index?: number | undefined
		inputHash?: Hex.Hex | undefined
	}[]
	totalAmount?: Amount
	failed?: boolean
}

function directTransferKey(
	token: Address.Address,
	to: Address.Address,
	amount: bigint,
): string {
	return `${token.toLowerCase()}:${to.toLowerCase()}:${amount.toString()}`
}

/** Keys of token transfers the transaction (or one of its calls) makes directly. */
/**
 * Each direct call proves one movement: a matching key is used up, so a second
 * identical transfer made by a contract in the same transaction stays neutral.
 */
function consumeDirectTransfer(
	keys: Map<string, number>,
	key: string,
): boolean {
	const count = keys.get(key) ?? 0
	if (count <= 0) return false
	keys.set(key, count - 1)
	return true
}

function findDirectTransferKeys(
	transaction: TransactionLike | undefined,
): Map<string, number> {
	const keys = new Map<string, number>()
	if (!transaction) return keys
	// A batch's top-level fields can mirror its first call: count each call once.
	const calls = transaction.calls?.length ? transaction.calls : [transaction]
	for (const call of calls) {
		const input = call.input ?? call.data
		if (!call.to || !input) continue
		try {
			const decoded = decodeFunctionData({ abi: Abis.tip20, data: input })
			if (
				decoded.functionName !== 'transfer' &&
				decoded.functionName !== 'transferWithMemo'
			)
				continue
			const [to, amount] = decoded.args as readonly [Address.Address, bigint]
			const key = directTransferKey(call.to, to, amount)
			keys.set(key, (keys.get(key) ?? 0) + 1)
		} catch {
			// Not a TIP-20 call this explorer decodes.
		}
	}
	return keys
}

type TransactionLike = {
	to?: Address.Address | null
	input?: Hex.Hex | null | undefined
	data?: Hex.Hex | null | undefined
	calls?:
		| readonly {
				to?: Address.Address | null
				input?: Hex.Hex | null | undefined
				data?: Hex.Hex | null | undefined
		  }[]
		| null
}

type FeeManagerAddLiquidityCall = {
	functionName: 'mint'
	args: readonly [Address.Address, Address.Address, bigint, Address.Address]
}

// A receipt's logs, decoded once however many of its Fill logs read them.
const parsedSiblingLogs = new WeakMap<
	readonly Log[],
	Log<bigint, number, boolean, AbiEvent>[]
>()

function parseSiblingLogs(logs: readonly Log[]) {
	let parsed = parsedSiblingLogs.get(logs)
	if (!parsed) {
		parsed = parseEventLogs({ abi, logs: [...logs] }) as Log<
			bigint,
			number,
			boolean,
			AbiEvent
		>[]
		parsedSiblingLogs.set(logs, parsed)
	}
	return parsed
}

export function parseKnownEvent(
	log: Log,
	options?: {
		getTokenMetadata?: Tip20.GetTip20MetadataFn
		streamChannelToken?: Address.Address
		/** The transaction's logs, which a propAMM v2 Fill reads its tokens from. */
		logs?: readonly Log[]
		/** The chain the log is on, which listed propAMM venues are looked up on. */
		chainId?: number
		/** The ladders propAMM v2 quotes rest on, which set their bid and ask. */
		getPropAmmShape?: GetPropAmmShapeFn
	},
): KnownEvent | null {
	const [event] = parseEventLogs({ abi, logs: [log] })
	if (!event) return null
	const siblings =
		options?.logs && event.topics[0]?.toLowerCase() === propAmmFillSelector
			? parseSiblingLogs(options.logs)
			: undefined

	const getTokenMetadata = options?.getTokenMetadata

	const createAmount = (value: bigint, token: Address.Address): Amount => {
		const metadata = getTokenMetadata?.(token)
		const amount: Amount = { token, value }
		if (metadata) {
			amount.currency = metadata.currency
			amount.decimals = metadata.decimals
			amount.symbol = metadata.symbol
		}
		return amount
	}

	const detectors = createDetectors(
		createAmount,
		getTokenMetadata,
		undefined,
		undefined,
		undefined,
		() => options?.streamChannelToken,
		undefined,
		options?.chainId,
		options?.getPropAmmShape,
	)

	const detected =
		detectors.propAmm(event, siblings) ||
		detectors.zone(event) ||
		detectors.tip20(event) ||
		detectors.tip20Factory(event) ||
		detectors.stablecoinDex(event) ||
		detectors.tip403Registry(event) ||
		detectors.receivePolicyGuard(event) ||
		detectors.feeManager(event) ||
		detectors.nonce(event) ||
		detectors.accountKeychain(event) ||
		detectors.configurableAccount(event) ||
		detectors.feeAmm(event) ||
		detectors.streamChannel(event) ||
		detectors.earn(event)

	if (!detected || isFeeTransferEvent(detected)) return null
	return detected
}

export function preferredEventsFilter(event: KnownEvent): boolean {
	return (
		event.type !== 'key authorized' &&
		event.type !== 'key revoked' &&
		event.type !== 'nonce incremented' &&
		event.type !== 'account registered'
	)
}

/**
 * Detects a contract call when viewing a transaction from the called contract's perspective.
 * Returns a KnownEvent if the viewer is the contract being called, otherwise null.
 */
function detectContractCall(
	receipt: TransactionReceipt,
	options?: {
		transaction?: TransactionLike
		viewer?: Address.Address
	},
): KnownEvent | null {
	const contractAddress = receipt.to

	if (!contractAddress) return null

	const transaction = options?.transaction
	const callInput = transaction?.input ?? transaction?.data

	// Need input data to show a contract call
	if (!callInput || callInput === '0x') return null

	const failed = receipt.status === 'reverted'

	return {
		type: 'contract call',
		parts: [
			{ type: 'action', value: 'Call' },
			{
				type: 'contractCall',
				value: { address: Address.checksum(contractAddress), input: callInput },
			},
		],
		failed,
	}
}

export function parseKnownEvents(
	receipt: TransactionReceipt,
	options?: {
		transaction?: TransactionLike
		getTokenMetadata?: Tip20.GetTip20MetadataFn
		viewer?: Address.Address
		/** Whose history this is: their own Earn interest replaces the batch payout. */
		holder?: Address.Address
		/** The chain the receipt is on, which listed propAMM venues are looked up on. */
		chainId?: number
		/** The ladders propAMM v2 quotes rest on, which set their bid and ask. */
		getPropAmmShape?: GetPropAmmShapeFn
	},
): KnownEvent[] {
	const { logs } = receipt
	const events = parseEventLogs({ abi, logs })
	const burnAtTransfers = findBurnAtTransfers(events)
	const zonePortals = createZonePortalMetadata(events)
	const getTokenMetadata = options?.getTokenMetadata
	const viewer = options?.viewer
	const transactionSender = receipt.from

	function isZonePortalAddress(address: Address.Address): boolean {
		return zonePortals.has(checksumAddress(address))
	}

	const createAmount = (value: bigint, token: Address.Address): Amount => {
		const metadata = getTokenMetadata?.(token)
		const amount: Amount = { token, value }
		if (metadata) {
			amount.currency = metadata.currency
			amount.decimals = metadata.decimals
			amount.symbol = metadata.symbol
		}
		return amount
	}

	const feeManagerCall: FeeManagerAddLiquidityCall | undefined = (() => {
		const transaction = options?.transaction
		if (!transaction) return

		const queue: TransactionLike[] = [transaction]

		while (queue.length > 0) {
			const call = queue.shift()
			if (!call) break

			const callTarget = call.to
			const callInput = call.input ?? call.data

			if (callTarget && callInput && Address.isEqual(callTarget, FEE_MANAGER))
				try {
					const decoded = decodeFunctionData({
						abi: Abis.feeAmm,
						data: callInput,
					})

					/**
					 * @note
					 * `Transfer` logs alone can't distinguish "Add Liquidity" from fee collection,
					 * since both send tokens to the `FeeManager`. Decoding `calldata` is the only way
					 * to catch explicit user mints. If the `FeeManager` starts emitting a dedicated event,
					 * we can revisit this and simplify the logic.
					 */
					if (decoded.functionName === 'mint') return decoded
				} catch {
					// fall through and continue searching other calls
				}

			// NOTE: We expand from the transaction to its calls here
			// which is why the queue is a TransactionLike, as it's looking at
			// multiple data types
			if (call.calls) queue.push(...call.calls)
		}
	})()

	const blockedTransferKeys = new Set<string>()
	for (const event of events) {
		if (event.eventName !== 'TransferBlocked') continue
		const { token, amount, receipt } = event.args as {
			token: Address.Address
			amount: bigint
			receipt: Hex.Hex
		}
		const decodedReceipt = decodeClaimReceiptV1(receipt)
		if (!decodedReceipt) continue
		blockedTransferKeys.add(
			`${Address.from(token)}:${Address.from(decodedReceipt.originator)}:${amount.toString()}`,
		)
	}

	const preferenceMap = new Map<string, string>()
	const feeTransferEvents: Array<{
		amount: bigint
		token: Address.Address
	}> = []

	// Map to store memos from TransferWithMemo events that pair with Mint/Burn
	// Key format: `${token}:${amount}:${address}` where address is `to` for Mint, `from` for Burn
	const mintBurnMemos = new Map<string, string>()

	for (const event of events) {
		let key: string | undefined

		// `TransferWithMemo` and `Transfer` events are paired with each other,
		// we will need to take preference on `TransferWithMemo` for those instances.
		if (event.eventName === 'TransferWithMemo') {
			const [_, from, to] = event.topics
			key = `${from}${to}`
		}

		// `Mint` and `Transfer`/`TransferWithMemo` events are paired with each other,
		// we will need to take preference on `Mint` for those instances.
		if (event.eventName === 'Mint' && 'amount' in event.args) {
			const { amount, to } = event.args as {
				amount: bigint
				to: Address.Address
			}
			key = `mint:${event.address}:${amount}:${to}`
		}

		// `Burn` and `Transfer`/`TransferWithMemo` events are paired with each other,
		// we will need to take preference on `Burn` for those instances.
		if (event.eventName === 'Burn' && 'amount' in event.args) {
			const { amount, from } = event.args as {
				amount: bigint
				from: Address.Address
			}
			key = `burn:${event.address}:${amount}:${from}`
		}

		if (
			(event.eventName === 'DepositMade' ||
				event.eventName === 'EncryptedDepositMade') &&
			'netAmount' in event.args &&
			'fee' in event.args
		) {
			const { sender, token, netAmount, fee } = event.args as {
				sender: Address.Address
				token: Address.Address
				netAmount: bigint
				fee: bigint
			}
			key = createZoneDepositTransferKey({
				sender,
				portal: event.address,
				token,
				amount: netAmount + fee,
			})
		}

		if (event.eventName === 'WithdrawalProcessed' && 'amount' in event.args) {
			const { to, token, amount } = event.args as {
				to: Address.Address
				token: Address.Address
				amount: bigint
			}
			key = createZoneWithdrawalTransferKey({
				portal: event.address,
				recipient: to,
				token,
				amount,
			})
		}

		if (event.eventName === 'BounceBack' && 'amount' in event.args) {
			const { fallbackRecipient, token, amount } = event.args as {
				fallbackRecipient: Address.Address
				token: Address.Address
				amount: bigint
			}
			key = createZoneWithdrawalTransferKey({
				portal: event.address,
				recipient: fallbackRecipient,
				token,
				amount,
			})
		}

		if (key) preferenceMap.set(key, event.eventName)
	}

	// Second pass: collect memos from TransferWithMemo events that pair with Mint/Burn
	for (const event of events) {
		if (event.eventName === 'TransferWithMemo' && 'memo' in event.args) {
			const { from, to, amount, memo } = event.args as {
				from: Address.Address
				to: Address.Address
				amount: bigint
				memo: Hex.Hex
			}
			const memoText = decodeMemoForDisplay(memo)
			if (!memoText) continue

			// Check if this pairs with a Mint (transfer from zero address)
			if (Address.isEqual(from, zeroAddress)) {
				const mintKey = `mint:${event.address}:${amount}:${to}`
				if (preferenceMap.get(mintKey) === 'Mint') {
					mintBurnMemos.set(mintKey, memoText)
				}
			}

			// Check if this pairs with a Burn (transfer to zero address)
			if (Address.isEqual(to, zeroAddress)) {
				const burnKey = `burn:${event.address}:${amount}:${from}`
				if (preferenceMap.get(burnKey) === 'Burn') {
					mintBurnMemos.set(burnKey, memoText)
				}
			}
		}
	}

	const streamChannelTokens = new Map<string, Address.Address>()

	function getStreamChannelToken(
		payer: Address.Address,
		payee: Address.Address,
	): Address.Address | undefined {
		const key = `${Address.from(payer)}-${Address.from(payee)}`
		return (
			streamChannelTokens.get(key) ??
			streamChannelTokens.get(`${Address.from(payee)}-${Address.from(payer)}`)
		)
	}

	// Create detectors after mintBurnMemos is populated so they can access the memos
	const detectors = createDetectors(
		createAmount,
		getTokenMetadata,
		mintBurnMemos,
		viewer,
		transactionSender,
		getStreamChannelToken,
		zonePortals,
		options?.chainId,
		options?.getPropAmmShape,
		findDirectTransferKeys(options?.transaction),
	)

	const dedupedEvents = events.filter((event) => {
		if (burnAtTransfers.has(event)) return false
		let include = true

		if (event.eventName === 'Transfer') {
			{
				// Check TransferWithMemo dedup
				const [_, from, to] = event.topics
				const key = `${from}${to}`
				if (preferenceMap.get(key)?.includes('TransferWithMemo'))
					include = false
			}
			// Check Mint dedup (transfer from zero address)
			if (
				'args' in event &&
				typeof event.args === 'object' &&
				event.args !== null
			) {
				const { from, to, amount } = event.args as {
					from: Address.Address
					to: Address.Address
					amount: bigint
				}
				if (
					Address.isEqual(to, RECEIVE_POLICY_GUARD) &&
					blockedTransferKeys.has(
						`${Address.from(event.address)}:${Address.from(from)}:${amount.toString()}`,
					)
				) {
					include = false
				}
				if (isZonePortalAddress(to)) {
					const zoneDepositKey = createZoneDepositTransferKey({
						sender: from,
						portal: to,
						token: event.address,
						amount,
					})
					if (
						preferenceMap.get(zoneDepositKey) === 'DepositMade' ||
						preferenceMap.get(zoneDepositKey) === 'EncryptedDepositMade'
					) {
						include = false
					}
				}
				if (isZonePortalAddress(from)) {
					const zoneWithdrawalKey = createZoneWithdrawalTransferKey({
						portal: from,
						recipient: to,
						token: event.address,
						amount,
					})
					const preferredZoneWithdrawalEvent =
						preferenceMap.get(zoneWithdrawalKey)
					if (
						preferredZoneWithdrawalEvent === 'WithdrawalProcessed' ||
						preferredZoneWithdrawalEvent === 'BounceBack'
					) {
						include = false
					}
				}
				if (Address.isEqual(from, zeroAddress)) {
					const mintKey = `mint:${event.address}:${amount}:${to}`
					if (preferenceMap.get(mintKey) === 'Mint') include = false
				}
			}
			// Check Burn dedup (transfer to zero address)
			if (
				'args' in event &&
				typeof event.args === 'object' &&
				event.args !== null
			) {
				const { from, to, amount } = event.args as {
					from: Address.Address
					to: Address.Address
					amount: bigint
				}
				if (Address.isEqual(to, zeroAddress)) {
					const burnKey = `burn:${event.address}:${amount}:${from}`
					if (preferenceMap.get(burnKey) === 'Burn') include = false
				}
			}
		}

		// Also filter out TransferWithMemo events that pair with Mint/Burn
		if (event.eventName === 'TransferWithMemo') {
			if (
				'args' in event &&
				typeof event.args === 'object' &&
				event.args !== null
			) {
				const { from, to, amount } = event.args as {
					from: Address.Address
					to: Address.Address
					amount: bigint
				}

				if (
					Address.isEqual(to, RECEIVE_POLICY_GUARD) &&
					blockedTransferKeys.has(
						`${Address.from(event.address)}:${Address.from(from)}:${amount.toString()}`,
					)
				) {
					include = false
				}

				if (isZonePortalAddress(to)) {
					const zoneDepositKey = createZoneDepositTransferKey({
						sender: from,
						portal: to,
						token: event.address,
						amount,
					})
					if (
						preferenceMap.get(zoneDepositKey) === 'DepositMade' ||
						preferenceMap.get(zoneDepositKey) === 'EncryptedDepositMade'
					) {
						include = false
					}
				}

				if (isZonePortalAddress(from)) {
					const zoneWithdrawalKey = createZoneWithdrawalTransferKey({
						portal: from,
						recipient: to,
						token: event.address,
						amount,
					})
					const preferredZoneWithdrawalEvent =
						preferenceMap.get(zoneWithdrawalKey)
					if (
						preferredZoneWithdrawalEvent === 'WithdrawalProcessed' ||
						preferredZoneWithdrawalEvent === 'BounceBack'
					) {
						include = false
					}
				}

				// Check Mint dedup (transfer from zero address)
				if (Address.isEqual(from, zeroAddress)) {
					const mintKey = `mint:${event.address}:${amount}:${to}`
					if (preferenceMap.get(mintKey) === 'Mint') include = false
				}

				// Check Burn dedup (transfer to zero address)
				if (Address.isEqual(to, zeroAddress)) {
					const burnKey = `burn:${event.address}:${amount}:${from}`
					if (preferenceMap.get(burnKey) === 'Burn') include = false
				}
			}
		}

		return include
	})

	const knownEvents: KnownEvent[] = []

	// Detect contract creation (transaction.to is null for deployments)
	const transaction = options?.transaction
	if (transaction && transaction.to === null && receipt.contractAddress) {
		knownEvents.push({
			type: 'contract creation',
			parts: [
				{ type: 'action', value: 'Deploy Contract' },
				{ type: 'account', value: receipt.contractAddress },
			],
		})
	}

	if (feeManagerCall && feeManagerCall.functionName === 'mint') {
		const validatorToken = feeManagerCall.args[1]
		const amountValidatorToken = feeManagerCall.args[2]

		knownEvents.push({
			type: 'mint',
			parts: [
				{ type: 'action', value: 'Add Liquidity' },
				{
					type: 'amount',
					value: createAmount(amountValidatorToken, validatorToken),
				},
			],
		})
	}

	// Detect and group swap events (two transfers involving the stablecoin exchange)
	const swapIndices = new Set<number>()

	// Find all transfers in the events
	const transferEvents = dedupedEvents
		.map((event, index) => ({ event, index }))
		.filter(({ event }) => isTransferEvent(event))
		.map(({ event, index }) => ({
			event: event as typeof event & {
				eventName: 'Transfer' | 'TransferWithMemo'
				args: TransferEventArgs
			},
			index,
		}))

	// A propAMM trade is self-identifying through TradeExecuted or a v2 Fill.
	// Hide the two settlement transfers so the receipt shows one swap summary
	// instead.
	for (const fill of dedupedEvents) {
		if (fill.topics[0]?.toLowerCase() !== propAmmFillSelector) continue
		const { input, output } = findPropAmmFillTransfers(fill, dedupedEvents)
		// Hide only the two transfers the swap summary shows.
		if (!input || !output) continue
		swapIndices.add(input.index)
		swapIndices.add(output.index)
	}
	// A TradeExecuted hides every transfer of its input and output legs. Trades
	// that share a leg hide the same transfers, so each leg is added once.
	const propAmmTransfers = getPropAmmTransferIndex(dedupedEvents)
	const hiddenTradeLegs = new Set<string>()
	const hideTradeLeg = (map: Map<string, PropAmmTransfer[]>, key: string) => {
		if (hiddenTradeLegs.has(key)) return
		hiddenTradeLegs.add(key)
		for (const { index } of map.get(key) ?? []) swapIndices.add(index)
	}
	for (const trade of dedupedEvents) {
		if (trade.topics[0]?.toLowerCase() !== propAmmTradeSelector) continue
		const { taker, tokenIn, tokenOut, amountIn, amountOut } = trade.args as {
			taker: Address.Address
			tokenIn: Address.Address
			tokenOut: Address.Address
			amountIn: bigint
			amountOut: bigint
		}
		const venue = addressKey(trade.address)
		hideTradeLeg(
			propAmmTransfers.tokenRoute,
			`${addressKey(tokenIn)}:${addressKey(taker)}:${venue}:${amountIn}`,
		)
		hideTradeLeg(
			propAmmTransfers.tokenSource,
			`${addressKey(tokenOut)}:${venue}:${amountOut}`,
		)
	}

	// The DEX takes a taker's tokens in, fills orders for it, then pays it
	// out. Only TIP-20 transfers around a fill the DEX itself emitted for the
	// same taker name it as the venue: any contract can emit a Transfer
	// naming the DEX, and tokens can pass through it for other reasons.
	// Index the DEX's fills by taker so each pair checks for one between its
	// transfers without rescanning the logs.
	const dexFillIndicesByTaker = new Map<string, number[]>()
	for (const [index, event] of dedupedEvents.entries()) {
		if (
			event.eventName !== 'OrderFilled' ||
			!Address.isEqual(event.address, STABLECOIN_EXCHANGE)
		)
			continue
		const taker = (event.args as { taker?: unknown }).taker
		if (typeof taker !== 'string') continue
		const key = taker.toLowerCase()
		const indices = dexFillIndicesByTaker.get(key)
		if (indices) indices.push(index)
		else dexFillIndicesByTaker.set(key, [index])
	}
	const dexFillBetween = (
		start: number,
		end: number,
		taker: Address.Address,
	) => {
		const indices = dexFillIndicesByTaker.get(taker.toLowerCase())
		if (!indices) return false
		// The first fill after start, by binary search over ascending indices.
		let low = 0
		let high = indices.length
		while (low < high) {
			const middle = (low + high) >>> 1
			if (indices[middle] <= start) low = middle + 1
			else high = middle
		}
		return low < indices.length && indices[low] < end
	}

	// Look for swap pairs: a transfer TO the exchange settles against the next
	// transfer FROM it. Find each transfer's next one FROM the exchange in a
	// single backward pass, so pairing stays linear in the number of logs.
	const nextFromExchange = new Array<number | undefined>(transferEvents.length)
	let nextFrom: number | undefined
	for (let index = transferEvents.length - 1; index >= 0; index--) {
		nextFromExchange[index] = nextFrom
		if (
			Address.isEqual(
				transferEvents[index].event.args.from,
				STABLECOIN_EXCHANGE,
			)
		)
			nextFrom = index
	}

	for (let index = 0; index < transferEvents.length - 1; index++) {
		const { event: event1, index: idx1 } = transferEvents[index]
		const args1 = event1.args
		if (!Address.isEqual(args1.to, STABLECOIN_EXCHANGE)) continue

		const innerIndex = nextFromExchange[index]
		if (innerIndex === undefined) continue
		const { event: event2, index: idx2 } = transferEvents[innerIndex]
		const args2 = event2.args

		// This is a swap - create a single swap event
		knownEvents.push({
			type: 'swap',
			parts: [
				{ type: 'action', value: 'Swap' },
				{
					type: 'amount',
					value: createAmount(args1.amount, event1.address),
				},
				{ type: 'text', value: 'for' },
				{
					type: 'amount',
					value: createAmount(args2.amount, event2.address),
				},
				...(isTip20Token(event1.address) &&
				isTip20Token(event2.address) &&
				Address.isEqual(args1.from, args2.to) &&
				dexFillBetween(idx1, idx2, args1.from)
					? ([
							{ type: 'text', value: 'on' },
							{
								type: 'dexRoute',
								value: { from: event1.address, to: event2.address },
							},
						] as const)
					: []),
			],
		})

		// Mark these events as processed
		swapIndices.add(idx1)
		swapIndices.add(idx2)
	}

	const cardSpendRouterSpents = routerSpentByProgram(dedupedEvents)
	const cardSpendTransferIndices = findCardSpendTransferIndices(
		dedupedEvents,
		cardSpendRouterSpents,
	)

	const streamChannelIndices = new Set<number>()
	const hasStreamChannelEvents = dedupedEvents.some((event) =>
		isStreamChannelAddress(event.address),
	)

	if (hasStreamChannelEvents) {
		// Collect stream channel events to find payer/payee pairs
		const streamChannelPairs: Array<{
			payer: Address.Address
			payee: Address.Address
		}> = []
		for (const event of dedupedEvents) {
			if (!isStreamChannelAddress(event.address)) continue
			const args = event.args as {
				payer?: Address.Address
				payee?: Address.Address
			}
			if (args.payer && args.payee) {
				streamChannelPairs.push({ payer: args.payer, payee: args.payee })
			}
		}

		for (const [index, event] of dedupedEvents.entries()) {
			if (!isTransferEvent(event)) continue

			const streamChannel = STREAM_CHANNELS.find(
				(streamChannel) =>
					Address.isEqual(event.args.from, streamChannel) ||
					Address.isEqual(event.args.to, streamChannel),
			)

			if (!streamChannel) continue

			streamChannelIndices.add(index)

			// Associate this transfer's token with the matching payer/payee pair
			const otherParty = Address.isEqual(event.args.from, streamChannel)
				? event.args.to
				: event.args.from
			for (const pair of streamChannelPairs) {
				if (
					Address.isEqual(otherParty, pair.payer) ||
					Address.isEqual(otherParty, pair.payee)
				) {
					const key = `${Address.from(pair.payer)}-${Address.from(pair.payee)}`
					if (!streamChannelTokens.has(key)) {
						streamChannelTokens.set(key, event.address)
					}
				}
			}
		}
	}

	// Map log events to known events.
	for (let index = 0; index < dedupedEvents.length; index++) {
		// Skip events that are part of a swap
		if (swapIndices.has(index)) continue
		if (streamChannelIndices.has(index)) continue
		if (cardSpendTransferIndices.has(index)) continue

		const event = dedupedEvents[index]

		const detected =
			detectors.propAmm(event, dedupedEvents) ||
			detectors.feePayer(event) ||
			detectors.zone(event) ||
			detectors.tip20(event) ||
			detectors.tip20Factory(event) ||
			detectors.stablecoinDex(event) ||
			detectors.tip403Registry(event) ||
			detectors.receivePolicyGuard(event) ||
			detectors.feeManager(event) ||
			detectors.nonce(event) ||
			detectors.accountKeychain(event) ||
			detectors.configurableAccount(event) ||
			detectors.feeAmm(event) ||
			detectors.streamChannel(event) ||
			createCardSpendSummary(event, cardSpendRouterSpents, createAmount) ||
			createEarnReceiptSummary(
				event,
				dedupedEvents,
				createAmount,
				options?.holder,
			)

		if (!detected) continue

		if (isFeeTransferEvent(detected)) {
			feeTransferEvents.push(detected)
			continue
		}

		// Filter by viewer if specified - only include events involving the viewer
		if (viewer && 'meta' in detected && detected.meta) {
			const involvesViewer =
				(detected.meta.from && Address.isEqual(detected.meta.from, viewer)) ||
				(detected.meta.to && Address.isEqual(detected.meta.to, viewer))
			if (!involvesViewer) continue
		}

		knownEvents.push(detected)
	}

	// If no known events, look for a known contract call event
	if (knownEvents.length === 0) {
		const contractCallEvent = detectContractCall(receipt, options)
		if (contractCallEvent) {
			knownEvents.push(contractCallEvent)
		}
	}

	// If no known events, check for self-transfer (from === to with empty calldata)
	if (
		knownEvents.length === 0 &&
		transaction?.to &&
		Address.isEqual(receipt.from, transaction.to)
	) {
		const callInput = transaction.input ?? transaction.data
		const isEmptyCall = !callInput || callInput === '0x'
		if (isEmptyCall) {
			knownEvents.push({
				type: 'self transfer',
				parts: [
					{ type: 'action', value: 'Self Transfer' },
					{ type: 'account', value: receipt.from },
				],
			})
		}
	}

	// If no known events were parsed but there was a fee transfer,
	// show it as a fee payment event
	if (knownEvents.length === 0 && feeTransferEvents.length > 0) {
		const parts: KnownEventPart[] = [{ type: 'action', value: 'Pay Fee' }]

		for (const [index, fee] of feeTransferEvents.entries()) {
			if (index > 0) parts.push({ type: 'text', value: 'and' })
			parts.push({
				type: 'amount',
				value: createAmount(fee.amount, fee.token),
			})
		}

		knownEvents.push({
			type: 'fee',
			parts,
		})
	}

	return knownEvents
}

// Call Decoding (for contracts that emit no events, e.g., validator precompile)

// Validator config address (use Addresses.validator when viem exports it)
const VALIDATOR_CONFIG = '0xcccccccc00000000000000000000000000000000'

type CallDecoder = (
	functionName: string,
	args: readonly unknown[],
	to: Address.Address,
) => KnownEvent | null

function decodeValidatorConfigCall(
	functionName: string,
	args: readonly unknown[],
): KnownEvent | null {
	switch (functionName) {
		case 'addValidator': {
			const [newValidatorAddress, _publicKey, active] = args as [
				Address.Address,
				Hex.Hex,
				boolean,
			]
			return {
				type: 'add validator',
				parts: [
					{ type: 'action', value: 'Add Validator' },
					{ type: 'account', value: newValidatorAddress },
					{
						type: 'text',
						value: active ? '(active)' : '(inactive)',
					},
				],
			}
		}
		case 'updateValidator': {
			const [newValidatorAddress] = args as [Address.Address]
			return {
				type: 'update validator',
				parts: [
					{ type: 'action', value: 'Update Validator' },
					{ type: 'account', value: newValidatorAddress },
				],
			}
		}
		case 'changeValidatorStatus': {
			const [validator, active] = args as [Address.Address, boolean]
			return {
				type: 'change validator status',
				parts: [
					{
						type: 'action',
						value: active ? 'Activate Validator' : 'Deactivate Validator',
					},
					{ type: 'account', value: validator },
				],
			}
		}
		case 'changeOwner': {
			const [newOwner] = args as [Address.Address]
			return {
				type: 'change owner',
				parts: [
					{ type: 'action', value: 'Change Owner' },
					{ type: 'text', value: 'to' },
					{ type: 'account', value: newOwner },
				],
			}
		}
		case 'setNextFullDkgCeremony': {
			const [epoch] = args as [bigint]
			return {
				type: 'set dkg ceremony',
				parts: [
					{ type: 'action', value: 'Schedule DKG Ceremony' },
					{ type: 'text', value: `at epoch ${epoch.toString()}` },
				],
			}
		}
		case 'getValidators':
			return {
				type: 'get validators',
				parts: [{ type: 'action', value: 'Get Validators' }],
			}
		case 'owner':
			return {
				type: 'get owner',
				parts: [{ type: 'action', value: 'Get Owner' }],
			}
		case 'validatorCount':
			return {
				type: 'get validator count',
				parts: [{ type: 'action', value: 'Get Validator Count' }],
			}
		case 'getNextFullDkgCeremony':
			return {
				type: 'get dkg ceremony',
				parts: [{ type: 'action', value: 'Get Next DKG Ceremony' }],
			}
		case 'validators': {
			const [validator] = args as [Address.Address]
			return {
				type: 'get validator',
				parts: [
					{ type: 'action', value: 'Get Validator' },
					{ type: 'account', value: validator },
				],
			}
		}
		default:
			return null
	}
}

function decodeZoneFactoryCall(
	functionName: string,
	args: readonly unknown[],
): KnownEvent | null {
	if (functionName !== 'createZone') return null

	const [params] = args as readonly [
		{
			initialToken: Address.Address
			admin: Address.Address
			sequencer?: Address.Address
			sequencers?: readonly Address.Address[]
			threshold?: number
			rpcUrl: string
			verifier?: Address.Address
		},
	]
	const sequencers =
		params.sequencers ?? (params.sequencer ? [params.sequencer] : [])
	const note: NonNullable<KnownEvent['note']> = [
		['Admin', { type: 'account', value: params.admin }],
		...sequencers.map((sequencer, index): [string, KnownEventPart] => [
			`Sequencer ${index + 1}`,
			{ type: 'account', value: sequencer },
		]),
		['RPC URL', { type: 'text', value: params.rpcUrl }],
	]
	if (params.threshold !== undefined)
		note.push(['Threshold', { type: 'number', value: params.threshold }])
	if (params.verifier)
		note.push(['Verifier', { type: 'account', value: params.verifier }])

	return {
		type: 'zone creation',
		parts: [
			{ type: 'action', value: 'Create Zone' },
			{ type: 'text', value: 'with' },
			{ type: 'token', value: { address: params.initialToken } },
		],
		note,
	}
}

function decodeZonePortalCall(
	functionName: string,
	args: readonly unknown[],
	to: Address.Address,
): KnownEvent | null {
	const zoneId = getZonePortalId(to)
	const zoneName = zoneId === undefined ? 'Zone' : `Zone ${zoneId}`

	switch (functionName) {
		case 'deposit': {
			if (typeof args[1] === 'bigint')
				return decodeEncryptedZoneDeposit(args, zoneName)

			const [token, recipient, amount, memo, refundRecipient] = args as [
				Address.Address,
				Address.Address,
				bigint,
				Hex.Hex,
				Address.Address,
			]
			const note: NonNullable<KnownEvent['note']> = [
				['Refund Recipient', { type: 'account', value: refundRecipient }],
			]
			const decodedMemo = decodeMemoForDisplay(memo)
			if (decodedMemo)
				note.unshift(['Memo', { type: 'text', value: decodedMemo }])
			return {
				type: 'zone deposit',
				parts: [
					{ type: 'action', value: `Deposit to ${zoneName}` },
					{ type: 'amount', value: { token, value: amount } },
					{ type: 'text', value: 'for' },
					{ type: 'account', value: recipient },
				],
				note,
			}
		}
		case 'depositEncrypted':
			return decodeEncryptedZoneDeposit(args, zoneName)
		case 'pause':
			return {
				type: 'zone portal paused',
				parts: [{ type: 'action', value: `Pause ${zoneName} Portal` }],
			}
		case 'submitBatch': {
			// T13 inserts tokenEnablementTransition after depositQueueTransition.
			const offset = args.length === 10 ? 1 : 0
			const tempoBlockNumber = args[0] as bigint
			const withdrawalQueueHash = args[4 + offset] as Hex.Hex
			const zoneHeight = args[7 + offset] as bigint
			return {
				type: 'zone batch submission',
				parts: [{ type: 'action', value: 'Submit Zone Batch' }],
				note: [
					['Tempo Block', { type: 'number', value: tempoBlockNumber }],
					['Zone Height', { type: 'number', value: zoneHeight }],
					zoneBatchWithdrawalNote(withdrawalQueueHash),
				],
				meta: {
					zoneBatch: {
						portal: to,
						nextBlockHash: (args[2] as { nextBlockHash: Hex.Hex })
							.nextBlockHash,
						nextProcessedDepositQueueHash: (
							args[3] as { nextProcessedHash: Hex.Hex }
						).nextProcessedHash,
						withdrawalQueueHash,
					},
				},
			}
		}
		default:
			return null
	}
}

function decodeEncryptedZoneDeposit(
	args: readonly unknown[],
	zoneName: string,
): KnownEvent {
	const [token, amount, keyIndex, _encrypted, refundRecipient] = args as [
		Address.Address,
		bigint,
		bigint,
		unknown,
		Address.Address,
	]
	return {
		type: 'zone encrypted deposit',
		parts: [
			{ type: 'action', value: `Encrypted Deposit to ${zoneName}` },
			{ type: 'amount', value: { token, value: amount } },
		],
		note: [
			['Key Index', { type: 'number', value: keyIndex }],
			['Refund Recipient', { type: 'account', value: refundRecipient }],
		],
	}
}

function decodeZoneOutboxCall(
	functionName: string,
	args: readonly unknown[],
): KnownEvent | null {
	if (functionName !== 'requestWithdrawal') return null
	const [token, recipient, amount, memo, gasLimit, fallbackRecipient] =
		args as [
			Address.Address,
			Address.Address,
			bigint,
			Hex.Hex,
			bigint,
			Address.Address,
		]
	const note: NonNullable<KnownEvent['note']> = [
		['Gas Limit', { type: 'number', value: gasLimit }],
		['Fallback Recipient', { type: 'account', value: fallbackRecipient }],
	]
	const decodedMemo = decodeMemoForDisplay(memo)
	if (decodedMemo) note.unshift(['Memo', { type: 'text', value: decodedMemo }])
	return {
		type: 'zone withdrawal request',
		parts: [
			{ type: 'action', value: 'Request Zone Withdrawal' },
			{ type: 'amount', value: { token, value: amount } },
			{ type: 'text', value: 'to' },
			{ type: 'account', value: recipient },
		],
		note,
	}
}

const callDecoders: Record<
	string,
	{ abi: readonly unknown[]; decoder: CallDecoder }
> = {
	[VALIDATOR_CONFIG.toLowerCase()]: {
		abi: Abis.validatorConfig,
		decoder: decodeValidatorConfigCall,
	},
	[Addresses.zoneFactory.toLowerCase()]: {
		abi: zoneFactoryAbi,
		decoder: decodeZoneFactoryCall,
	},
	[Addresses.zonePortalImplementation.toLowerCase()]: {
		abi: zonePortalAbi,
		decoder: decodeZonePortalCall,
	},
	[Addresses.zoneOutbox.toLowerCase()]: {
		abi: zoneOutboxAbi,
		decoder: decodeZoneOutboxCall,
	},
}

/**
 * Decode a contract call to a human-readable KnownEvent.
 * Returns null if the call cannot be decoded or the target is not a known contract.
 * Use for contracts that emit no events (e.g., validator precompile).
 */
export function decodeKnownCall(
	to: Address.Address,
	input: Hex.Hex,
): KnownEvent | null {
	if (!input || input === '0x') return null

	const entry = isDeterministicZonePortalAddress(to)
		? { abi: zonePortalAbi, decoder: decodeZonePortalCall }
		: callDecoders[to.toLowerCase()]
	if (!entry) return null

	try {
		const decoded = decodeFunctionData({
			abi: entry.abi as readonly unknown[],
			data: input,
		})
		return entry.decoder(decoded.functionName, decoded.args ?? [], to)
	} catch {
		return null
	}
}

export function decodeKnownTransactionCall(
	transaction: TransactionLike,
): KnownEvent | null {
	return decodeKnownTransactionCalls(transaction)[0] ?? null
}

/** Decode each top-level operation once; Tempo's to/input alias its first call. */
export function decodeKnownTransactionCalls(
	transaction: TransactionLike,
	status?: TransactionReceipt['status'],
): KnownEvent[] {
	const calls = transaction.calls?.length ? transaction.calls : [transaction]
	return calls.flatMap((call, index) => {
		const input = call.input ?? call.data
		if (call.to && input && input !== '0x') {
			const decoded = decodeKnownCall(call.to, input)
			if (decoded)
				return [
					{
						...decoded,
						evidence: [
							{
								kind: 'call' as const,
								address: call.to,
								index,
								inputHash: keccak256(input),
							},
						],
						...(status === 'reverted'
							? {
									failed: true,
									parts: decoded.parts.map((part) =>
										part.type === 'action'
											? { ...part, value: `${part.value} (failed)` }
											: part,
									),
								}
							: {}),
					},
				]
		}
		return []
	})
}

function zoneBatchWithdrawalNote(hash: Hex.Hex): [string, KnownEventPart] {
	return hash === zeroHash
		? ['Withdrawals', { type: 'text', value: 'None' }]
		: ['Withdrawal Queue', { type: 'hex', value: hash }]
}
