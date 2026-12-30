import { createServerFn } from '@tanstack/react-start'
import { type InferResponseType, parseResponse } from 'hono/client'
import type { Address, Hex } from 'ox'
import { getChainId } from 'wagmi/actions'
import * as z from 'zod/mini'
import { TOKEN_COUNT_MAX } from '#lib/constants'
import {
	annotateEarnTransfers,
	type EarnTransferAnnotation,
} from '#lib/server/earn-transfers'
import { isTip20Address } from '#lib/domain/tip20'
import {
	ERC20_FILTERED_TRANSFER_DEPTH,
	fetchErc20HoldersFromLogs,
	fetchErc20TransfersFromLogs,
} from '#lib/server/erc20'
import { api } from '#lib/server/tempo-api'
import { zAddress } from '#lib/zod'
import { getWagmiConfig } from '#wagmi.config.ts'

const CACHE_TTL = 60_000
const CACHE_MAX_ENTRIES = 20
const COUNT_CAP = TOKEN_COUNT_MAX

type TokenDetails = InferResponseType<
	(typeof api.v1.tokens)[':token']['$get'],
	200
>

type CacheEntry<T> = { data: T; timestamp: number }

function setCached<T>(
	cache: Map<string, CacheEntry<T>>,
	key: string,
	data: T,
): void {
	if (!cache.has(key) && cache.size >= CACHE_MAX_ENTRIES) {
		const oldestKey = cache.keys().next().value
		if (oldestKey) cache.delete(oldestKey)
	}
	cache.delete(key)
	cache.set(key, { data, timestamp: Date.now() })
}

const tokenDetailsCache = new Map<
	string,
	CacheEntry<TokenDetails | undefined>
>()

/**
 * Cached token detail lookup shared by the holders / transfers server fns:
 * exact `holderCount`, `totalSupply`, and lifetime `transferStats`.
 * `createdAt` is intentionally omitted because the creation lookup can add
 * several seconds and neither paginated view consumes it.
 */
async function getTokenDetails(
	chainId: number,
	address: Address.Address,
): Promise<TokenDetails | undefined> {
	const cacheKey = `${chainId}-${address}`
	const cached = tokenDetailsCache.get(cacheKey)
	if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data

	const details = await parseResponse(
		api.v1.tokens[':token'].$get({
			param: { token: address },
			query: {
				chainId: String(chainId),
				include: 'holderCount,transferStats',
			},
		}),
	).catch((error) => {
		console.error(`Failed to fetch token details for ${address}:`, error)
		return undefined
	})

	setCached(tokenDetailsCache, cacheKey, details)
	return details
}

/**
 * Resolves `total`/`totalCapped` for the numbered-pagination UI: prefer the
 * exact count when the API provides one, otherwise infer from the fetched
 * page (exact when the feed ends inside it). Totals are clamped to the
 * largest page-aligned row count inside the API's positional window so every
 * page the UI offers stays requestable.
 */
export function resolveTotal(options: {
	exactCount: number | undefined
	exactCountCapped?: boolean | undefined
	page: number
	limit: number
	rows: number
	exhausted: boolean
}): { total: number; totalCapped: boolean } {
	const { exactCount, exactCountCapped, page, limit, rows, exhausted } = options
	const maxNavigableRows = Math.floor(COUNT_CAP / limit) * limit
	if (exactCount !== undefined) {
		const totalCapped =
			Boolean(exactCountCapped) || exactCount > maxNavigableRows
		return {
			total: totalCapped ? maxNavigableRows : exactCount,
			totalCapped,
		}
	}
	if (exhausted)
		return {
			total: Math.min((page - 1) * limit + rows, maxNavigableRows),
			totalCapped: false,
		}
	return { total: maxNavigableRows, totalCapped: true }
}

const FetchTokenHoldersInputSchema = z.object({
	address: zAddress({ lowercase: true }),
	page: z.coerce.number().check(z.gte(1)),
	limit: z.coerce.number().check(z.gte(5), z.lte(200)),
})

export type FetchTokenHoldersInput = z.infer<
	typeof FetchTokenHoldersInputSchema
>

export type TokenHoldersApiResponse = {
	holders: Array<{
		address: Address.Address
		balance: string
	}>
	total: number
	totalCapped: boolean
	totalBalance: string
	/** Set when holders can't be computed (a plain ERC-20 past the log scan limit). */
	unavailable?: boolean | undefined
}

const EMPTY_HOLDERS_RESPONSE: TokenHoldersApiResponse = {
	holders: [],
	total: 0,
	totalCapped: false,
	totalBalance: '0',
}

export const fetchHolders = createServerFn({ method: 'POST' })
	.inputValidator((input) => FetchTokenHoldersInputSchema.parse(input))
	.handler(async ({ data }) => {
		try {
			if (data.page * data.limit > COUNT_CAP) return EMPTY_HOLDERS_RESPONSE
			const chainId = getChainId(getWagmiConfig())

			// The Tempo API indexes TIP-20 holders only; rebuild a plain
			// ERC-20's holders from its Transfer logs.
			if (!isTip20Address(data.address))
				return await fetchErc20HoldersFromLogs({
					chainId,
					token: data.address,
					page: data.page,
					limit: data.limit,
				})

			const [details, page] = await Promise.all([
				getTokenDetails(chainId, data.address),
				parseResponse(
					api.v1.tokens[':token'].holders.$get({
						param: { token: data.address },
						query: {
							chainId: String(chainId),
							limit: String(data.limit),
							page: String(data.page),
						},
					}),
				),
			])

			return {
				holders: page.data.map((holder) => ({
					address: holder.address as Address.Address,
					balance: holder.balance,
				})),
				...resolveTotal({
					exactCount: details?.holderCount,
					page: data.page,
					limit: data.limit,
					rows: page.data.length,
					exhausted: page.nextCursor === null,
				}),
				totalBalance: details?.totalSupply ?? '0',
			}
		} catch (error) {
			console.error('Failed to fetch holders:', error)
			return EMPTY_HOLDERS_RESPONSE
		}
	})

const FetchTokenTransfersInputSchema = z.object({
	address: zAddress({ lowercase: true }),
	page: z.coerce.number().check(z.gte(1)),
	limit: z.coerce.number().check(z.gte(5), z.lte(200)),
	account: z.optional(zAddress({ lowercase: true })),
})

export type FetchTokenTransfersInput = z.infer<
	typeof FetchTokenTransfersInputSchema
>

export type TokenTransfersApiResponse = {
	transfers: Array<{
		id: string
		from: Address.Address
		to: Address.Address
		value: string
		transactionHash: Hex.Hex
		blockNumber: string
		timestamp: string | null
	}>
	total: number
	totalCapped: boolean
}

const EMPTY_TRANSFERS_RESPONSE: TokenTransfersApiResponse = {
	transfers: [],
	total: 0,
	totalCapped: false,
}

const FetchAccountTransfersInputSchema = z.object({
	account: zAddress({ lowercase: true }),
	page: z.coerce.number().check(z.gte(1)),
	limit: z.coerce.number().check(z.gte(5), z.lte(200)),
	direction: z.optional(z.enum(['in', 'out'])),
})

export type AccountTransfersApiResponse = {
	transfers: Array<
		{
			id: string
			from: Address.Address
			to: Address.Address
			value: string
			transactionHash: Hex.Hex
			blockNumber: string
			timestamp: string | null
			token: {
				address: Address.Address
				symbol: string
				decimals: number
				currency: string
			}
		} & EarnTransferAnnotation
	>
	total: number
	totalCapped: boolean
}

const EMPTY_ACCOUNT_TRANSFERS_RESPONSE: AccountTransfersApiResponse = {
	transfers: [],
	total: 0,
	totalCapped: false,
}

/**
 * Token transfers where the account is sender or recipient, across all
 * tokens (the address page's account-scoped Transfers tab). Rows span
 * multiple contracts, so each carries its token's symbol/decimals.
 */
export const fetchAccountTransfers = createServerFn({ method: 'POST' })
	.inputValidator((input) => FetchAccountTransfersInputSchema.parse(input))
	.handler(async ({ data }) => {
		try {
			if (data.page * data.limit > COUNT_CAP)
				return EMPTY_ACCOUNT_TRANSFERS_RESPONSE
			const chainId = getChainId(getWagmiConfig())

			const page = await parseResponse(
				api.v1.transfers.$get({
					query: {
						chainId: String(chainId),
						...(data.direction === 'in'
							? { recipient: data.account }
							: data.direction === 'out'
								? { sender: data.account }
								: { address: data.account }),
						limit: String(data.limit),
						page: String(data.page),
						include: 'totalCount',
					},
				}),
			)

			const rows = page.data.map((transfer) => ({
				id: transfer.id,
				from: transfer.sender as Address.Address,
				to: transfer.recipient as Address.Address,
				value: transfer.sourceAmount.baseUnits,
				transactionHash: transfer.transactionHash as Hex.Hex,
				blockNumber: String(transfer.blockNumber),
				timestamp: transfer.timestamp ?? null,
				token: {
					address: transfer.sourceToken.address as Address.Address,
					symbol: transfer.sourceToken.symbol,
					decimals: transfer.sourceToken.decimals,
					currency: transfer.sourceToken.currency,
				},
			}))
			return {
				transfers: await annotateEarnTransfers(data.account, chainId, rows),
				...resolveTotal({
					exactCount: page.meta?.totalCount,
					exactCountCapped: page.meta?.totalCountCapped,
					page: data.page,
					limit: data.limit,
					rows: page.data.length,
					exhausted: page.nextCursor === null,
				}),
			}
		} catch (error) {
			console.error('Failed to fetch account transfers:', error)
			throw error
		}
	})

export const fetchTransfers = createServerFn({ method: 'POST' })
	.inputValidator((input) => FetchTokenTransfersInputSchema.parse(input))
	.handler(async ({ data }) => {
		try {
			if (data.page * data.limit > COUNT_CAP) return EMPTY_TRANSFERS_RESPONSE
			const chainId = getChainId(getWagmiConfig())

			// The Tempo API indexes TIP-20 transfers only; read a plain
			// ERC-20's transfers from its Transfer logs.
			if (!isTip20Address(data.address)) {
				const { transfers, exhausted, truncated, total } =
					await fetchErc20TransfersFromLogs({
						chainId,
						token: data.address,
						page: data.page,
						limit: data.limit,
						account: data.account,
					})
				// Past the filtered depth cap the count is a lower bound: report it
				// as capped one row past the cap, so the UI shows it as "more than"
				// and still lets every listed page be reached.
				if (truncated)
					return {
						transfers,
						total: ERC20_FILTERED_TRANSFER_DEPTH + 1,
						totalCapped: true,
					}
				return {
					transfers,
					...resolveTotal({
						exactCount: total,
						page: data.page,
						limit: data.limit,
						rows: transfers.length,
						exhausted,
					}),
				}
			}

			const [details, page] = await Promise.all([
				getTokenDetails(chainId, data.address),
				parseResponse(
					api.v1.transfers.$get({
						query: {
							token: data.address,
							chainId: String(chainId),
							limit: String(data.limit),
							page: String(data.page),
							...(data.account
								? { address: data.account, include: 'totalCount' }
								: {}),
						},
					}),
				),
			])

			return {
				transfers: page.data.map((transfer) => ({
					id: transfer.id,
					from: transfer.sender as Address.Address,
					to: transfer.recipient as Address.Address,
					value: transfer.sourceAmount.baseUnits,
					transactionHash: transfer.transactionHash as Hex.Hex,
					blockNumber: String(transfer.blockNumber),
					timestamp: transfer.timestamp ?? null,
				})),
				...resolveTotal({
					exactCount: data.account
						? page.meta?.totalCount
						: details?.transferStats?.count,
					exactCountCapped: data.account
						? page.meta?.totalCountCapped
						: undefined,
					page: data.page,
					limit: data.limit,
					rows: page.data.length,
					exhausted: page.nextCursor === null,
				}),
			}
		} catch (error) {
			console.error('Failed to fetch transfers:', error)
			throw error
		}
	})
