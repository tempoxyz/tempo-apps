import { describe, expect, test } from 'vitest'
import { encodeEventTopics, type Hex, stringToHex } from 'viem'
import { Addresses } from 'viem/tempo'
import { Abis } from '#lib/abis'
import type { KnownEvent } from '#lib/domain/known-events'
import {
	activitiesToKnownEvents,
	selectTransactionDescriptionEvents,
} from '#lib/domain/transaction-activities'

describe('activitiesToKnownEvents', () => {
	test('names the Stablecoin DEX only for swaps indexed from its transfers', () => {
		const OUSD = '0x20c0000000000000000000006a37da5c996874be'
		const USDC = '0x20c000000000000000000000b9537d11c60e8b50'
		const taker = `0x${'9'.repeat(40)}` as const
		const transfer = (logIndex: number, from: Hex, to: Hex, token = OUSD) => ({
			address: token as Hex,
			logIndex,
			topics: encodeEventTopics({
				abi: Abis.tip20,
				eventName: 'Transfer',
				args: { from, to },
			}),
		})
		const fillFor = (logIndex: number, filledTaker: Hex) => ({
			address: Addresses.stablecoinDex,
			logIndex,
			topics: encodeEventTopics({
				abi: Abis.stablecoinDex,
				eventName: 'OrderFilled',
				args: { orderId: 1n, taker: filledTaker },
			}),
		})
		const fill = fillFor(14, taker)
		const swap = (logIndex: number) => ({
			id: `0x${'1'.repeat(64)}-${logIndex}`,
			logIndex,
			title: 'Tokens swapped',
			type: 'swap',
			data: {
				sourceAmount: { baseUnits: '5016012', decimals: 6 },
				sourceToken: { address: OUSD, symbol: 'OUSD' },
				destinationAmount: { baseUnits: '5016012', decimals: 6 },
				destinationToken: { address: USDC, symbol: 'USDC.e' },
			},
		})
		const attacker = `0x${'7'.repeat(40)}` as const
		const logs = [
			transfer(13, taker, Addresses.stablecoinDex),
			fill,
			// Another venue's settlement in the same transaction.
			transfer(20, taker, attacker),
			// A contract's own Transfer event naming the DEX.
			transfer(21, taker, Addresses.stablecoinDex, attacker),
		]
		const venue = (events: ReturnType<typeof activitiesToKnownEvents>) =>
			events.map((event) =>
				event.parts.some((part) => part.type === 'dexRoute'),
			)

		const [dex] = activitiesToKnownEvents([swap(13)], { logs })
		expect(dex?.parts.slice(-2)).toEqual([
			{ type: 'text', value: 'on' },
			{ type: 'dexRoute', value: { from: OUSD, to: USDC } },
		])
		expect(
			venue(activitiesToKnownEvents([swap(20), swap(21)], { logs })),
		).toEqual([false, false])
		// Without a fill the DEX emitted for this taker after taking its
		// tokens, nothing filled on its books for this swap.
		const others = logs.filter((log) => log !== fill)
		for (const fills of [[], [fillFor(14, attacker)], [fillFor(12, taker)]])
			expect(
				venue(
					activitiesToKnownEvents([swap(13)], { logs: [...others, ...fills] }),
				),
			).toEqual([false])
	})

	test('shows binary memos as hex from the receipt log', () => {
		const memo =
			'0xf20223bf2aeb0e24c73bd90d21fdfe04c7e731cb70cd648040836fb90ac31a38' as const
		const textMemo = stringToHex('Invoice 123', { size: 32 })
		const token = '0x20c0000000000000000000001621e21f71cf12fb' as const
		const from = '0xf5295637e0ce72225845322a2605306812851f16' as const
		const to = '0x26ec6abf0da64f00e8bd342de9b89e0c7646e3e3' as const
		const transfer = (logIndex: number, data: Record<string, string>) => ({
			id: `x-${logIndex}`,
			logIndex,
			title: 'Token transferred',
			type: 'transfer',
			data: { sender: from, recipient: to, ...data },
		})
		const log = (logIndex: number, value: Hex) => ({
			address: token as Hex,
			logIndex,
			topics: encodeEventTopics({
				abi: Abis.tip20,
				eventName: 'TransferWithMemo',
				args: { from, to, memo: value },
			}),
		})
		const memoNote = (events: ReturnType<typeof activitiesToKnownEvents>) =>
			events.map((event) => event.note?.find(([label]) => label === 'Memo'))
		const garbled = '\uFFFD\u0002#\uFFFD*\uFFFD\u000e$\uFFFD;'

		expect(
			memoNote(
				activitiesToKnownEvents(
					[transfer(2, { memo: garbled }), transfer(4, { memo: 'ignored' })],
					{ logs: [log(2, memo), log(4, textMemo)] },
				),
			),
		).toEqual([
			['Memo', { type: 'hex', value: memo }],
			['Memo', { type: 'text', value: 'Invoice 123' }],
		])
		// Without logs: hex from the API is kept, and undecodable text is dropped.
		expect(
			memoNote(
				activitiesToKnownEvents([
					transfer(2, { memo }),
					transfer(4, { memo: garbled }),
					transfer(6, { memo: 'Invoice 123' }),
					transfer(8, { memo: '0x payout' }),
					transfer(10, { memo: 'Order 42\nThanks' }),
				]),
			),
		).toEqual([
			['Memo', { type: 'hex', value: memo }],
			undefined,
			['Memo', { type: 'text', value: 'Invoice 123' }],
			['Memo', { type: 'text', value: '0x payout' }],
			['Memo', { type: 'text', value: 'Order 42 Thanks' }],
		])
	})

	test('does not show memos with text-direction characters as text', () => {
		const text = 'INV \u202E123'
		const memo = stringToHex(text, { size: 32 })
		const transfer = (value: string) => ({
			id: 'x-2',
			logIndex: 2,
			title: 'Token transferred',
			type: 'transfer',
			data: { memo: value },
		})
		const memoNote = (value: string) =>
			activitiesToKnownEvents([transfer(value)])[0]?.note?.find(
				([label]) => label === 'Memo',
			)

		expect(memoNote(memo)).toEqual(['Memo', { type: 'hex', value: memo }])
		expect(memoNote(text)).toBeUndefined()
		expect(memoNote('فاتورة 123')).toEqual([
			'Memo',
			{ type: 'text', value: 'فاتورة 123' },
		])
	})

	test('omits unknown activities so local descriptions can be used', () => {
		expect(
			activitiesToKnownEvents([
				{ id: 'unknown', title: 'Unknown', type: 'unknown', data: {} },
			]),
		).toEqual([])
	})

	test('omits nonce activity when a decoded call is available', () => {
		const knownCall = {
			type: 'zone batch submission',
			parts: [{ type: 'action' as const, value: 'Submit Zone Batch' }],
		}
		const activity = {
			type: 'nonce incremented',
			parts: [{ type: 'action' as const, value: 'Nonce Incremented' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [activity],
				fallbackEvents: [],
				knownCall,
			}),
		).toEqual([knownCall])
	})

	test('preserves nonce activity when no decoded call is available', () => {
		const activity = {
			type: 'nonce incremented',
			parts: [{ type: 'action' as const, value: 'Nonce Incremented' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [activity],
				fallbackEvents: [],
				knownCall: null,
			}),
		).toEqual([activity])
	})

	test('omits nonce activity when another indexed activity is available', () => {
		const batch = {
			type: 'zone batch submission',
			parts: [{ type: 'action' as const, value: 'Submit Zone Batch' }],
		}
		const nonce = {
			type: 'nonce incremented',
			parts: [{ type: 'action' as const, value: 'Nonce Incremented' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [batch, nonce],
				fallbackEvents: [],
				knownCall: null,
			}),
		).toEqual([batch])
	})

	test('recognizes nonce activity from its rendered action', () => {
		const batch = {
			type: 'zone batch submission',
			parts: [{ type: 'action' as const, value: 'Submit Zone Batch' }],
		}
		const nonce = {
			type: 'nonce',
			parts: [{ type: 'action' as const, value: 'Nonce Incremented' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [batch, nonce],
				fallbackEvents: [],
				knownCall: null,
			}),
		).toEqual([batch])
	})

	test('preserves token amounts and perspective for transfers', () => {
		expect(
			activitiesToKnownEvents([
				{
					id: 'activity-1',
					title: 'Token transferred',
					type: 'transfer',
					data: {
						direction: 'in',
						sender: '0x0000000000000000000000000000000000000001',
						recipient: '0x0000000000000000000000000000000000000002',
						sourceAmount: {
							baseUnits: '1230000',
							currency: 'USD',
							decimals: 6,
							formatted: '1.23',
						},
						sourceToken: {
							address: '0x20c0000000000000000000000000000000000001',
							symbol: 'USD',
						},
					},
				},
			]),
		).toMatchObject([
			{
				type: 'transfer',
				meta: {
					from: '0x0000000000000000000000000000000000000001',
					to: '0x0000000000000000000000000000000000000002',
				},
				parts: [
					{ type: 'action', value: 'Transfer' },
					{
						type: 'amount',
						value: {
							value: 1230000n,
							decimals: 6,
							symbol: 'USD',
						},
					},
					{ type: 'text', value: 'from' },
					{
						type: 'account',
						value: '0x0000000000000000000000000000000000000001',
					},
				],
			},
		])
	})

	test('labels an indexed transfer Send only when the decoded receipt proves it', () => {
		const from = '0x0000000000000000000000000000000000000001'
		const to = '0x0000000000000000000000000000000000000002'
		const amount = {
			token: '0x20c0000000000000000000000000000000000001',
			value: 1230000n,
		} as const
		const indexed: KnownEvent = {
			type: 'transfer',
			parts: [
				{ type: 'action', value: 'Transfer' },
				{ type: 'amount', value: amount },
			],
			meta: { from, to },
		}
		const decoded = (action: string): KnownEvent => ({
			type: 'send',
			parts: [
				{ type: 'action', value: action },
				{ type: 'amount', value: amount },
			],
			meta: { from, to },
		})
		const select = (fallback: KnownEvent) =>
			selectTransactionDescriptionEvents({
				activityEvents: [indexed],
				fallbackEvents: [fallback],
				knownCall: null,
			})

		expect(select(decoded('Send'))[0]?.parts[0]).toEqual({
			type: 'action',
			value: 'Send',
		})
		expect(select(decoded('Transfer'))[0]?.parts[0]).toEqual({
			type: 'action',
			value: 'Transfer',
		})
	})

	test('one proven send relabels only one identical indexed transfer', () => {
		const from = '0x0000000000000000000000000000000000000001'
		const to = '0x0000000000000000000000000000000000000002'
		const amount = {
			token: '0x20c0000000000000000000000000000000000001',
			value: 1230000n,
		} as const
		const transfer = (action: string, type: string): KnownEvent => ({
			type,
			parts: [
				{ type: 'action', value: action },
				{ type: 'amount', value: amount },
			],
			meta: { from, to },
		})
		const actions = selectTransactionDescriptionEvents({
			activityEvents: [
				transfer('Transfer', 'transfer'),
				transfer('Transfer', 'transfer'),
			],
			fallbackEvents: [transfer('Send', 'send')],
			knownCall: null,
		}).map((event) => event.parts[0])
		expect(actions).toEqual([
			{ type: 'action', value: 'Send' },
			{ type: 'action', value: 'Transfer' },
		])
	})

	test('maps an Earn redemption into a withdrawal from Earn', () => {
		expect(
			activitiesToKnownEvents([
				{
					id: 'activity-1',
					title: 'Shares redeemed',
					type: 'shares-redeemed',
					data: {
						assets: '49999',
						shares: '49999',
						assetToken: '0x20c0000000000000000000000000000000000001',
						shareToken: '0x20c0000000000000000000000000000000000002',
						status: 'completed',
						signer: 'self',
						vault: '0x10c063b3bbc396d7e4a0d4d48212d901e2943663',
					},
				},
			]),
		).toEqual([
			{
				type: 'shares-redeemed',
				parts: [
					{ type: 'action', value: 'Withdraw from Earn' },
					{
						type: 'amount',
						value: {
							value: 49999n,
							token: '0x20c0000000000000000000000000000000000001',
						},
					},
					{ type: 'text', value: 'using' },
					{
						type: 'amount',
						value: {
							value: 49999n,
							token: '0x20c0000000000000000000000000000000000002',
						},
					},
				],
			},
		])
	})

	test('maps a finalized Earn redemption into a withdrawal from Earn', () => {
		expect(
			activitiesToKnownEvents([
				{
					id: 'activity-1',
					title: 'Shares redemption finalized',
					type: 'shares-redemption-finalized',
					data: {
						assets: '49999',
						shares: '49999',
						assetToken: '0x20c0000000000000000000000000000000000001',
						shareToken: '0x20c0000000000000000000000000000000000002',
					},
				},
			]),
		).toEqual([
			{
				type: 'shares-redemption-finalized',
				parts: [
					{ type: 'action', value: 'Withdraw from Earn' },
					{
						type: 'amount',
						value: {
							value: 49999n,
							token: '0x20c0000000000000000000000000000000000001',
						},
					},
					{ type: 'text', value: 'using' },
					{
						type: 'amount',
						value: {
							value: 49999n,
							token: '0x20c0000000000000000000000000000000000002',
						},
					},
				],
			},
		])
	})

	test.each([
		[
			'private-assets-deposited',
			'Private Zone Deposit',
			'shares',
			'shareToken',
		],
		[
			'private-shares-redeemed',
			'Private Zone Withdrawal',
			'outputAmount',
			'outputToken',
		],
	])('simplifies %s', (type, action, amountKey, tokenKey) => {
		const token = '0x20c0000000000000000000000000000000000001'
		const portal = '0x5ad0000000000000000000000000000000000001'
		expect(
			activitiesToKnownEvents(
				[
					{
						id: 'activity-1',
						title: 'Low-level private activity',
						type,
						data: {
							actionId: `0x${'1'.repeat(64)}`,
							[amountKey]: '1000000',
							[tokenKey]: token,
							assets: '1000000',
							shares: '500000',
							assetToken: '0x20c0000000000000000000000000000000000002',
							shareToken: '0x20c0000000000000000000000000000000000003',
						},
					},
				],
				{ portal },
			),
		).toEqual([
			{
				type,
				parts: [
					{
						type: 'action',
						value:
							type === 'private-assets-deposited'
								? 'Deposit to Earn'
								: 'Withdraw from Earn',
					},
					{
						type: 'amount',
						value: {
							value: 1000000n,
							token: '0x20c0000000000000000000000000000000000002',
						},
					},
					{
						type: 'text',
						value: type === 'private-assets-deposited' ? 'for' : 'using',
					},
					{
						type: 'amount',
						value: {
							value: 500000n,
							token: '0x20c0000000000000000000000000000000000003',
						},
					},
				],
			},
			{
				type,
				parts: [
					{ type: 'action', value: action },
					{
						type: 'amount',
						value: {
							value: type === 'private-assets-deposited' ? 500000n : 1000000n,
							token:
								type === 'private-assets-deposited'
									? '0x20c0000000000000000000000000000000000003'
									: token,
						},
					},
					...(type === 'private-assets-deposited'
						? [
								{ type: 'text' as const, value: 'to' },
								{ type: 'account' as const, value: portal },
							]
						: []),
				],
			},
		])
	})
})

describe('selectTransactionDescriptionEvents for Zones', () => {
	const zoneDeposit = {
		type: 'zone deposit',
		parts: [{ type: 'action' as const, value: 'Deposit to Zone' }],
	}

	test('prefers a decoded Zone event over generic API activities', () => {
		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [
					{ type: 'approval', parts: [] },
					{ type: 'transfer', parts: [] },
				],
				fallbackEvents: [{ type: 'approval', parts: [] }, zoneDeposit],
				knownCall: null,
			}),
		).toEqual([zoneDeposit])
	})

	test('prefers a decoded Zone event over generic token and nonce activities', () => {
		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [
					{ type: 'mint', parts: [] },
					{ type: 'burn', parts: [] },
					{
						type: 'nonce incremented',
						parts: [{ type: 'action' as const, value: 'Nonce Incremented' }],
					},
				],
				fallbackEvents: [zoneDeposit],
				knownCall: null,
			}),
		).toEqual([zoneDeposit])
	})

	test('preserves semantic API activities for Earn transactions', () => {
		const vaultDeposit = {
			type: 'private-assets-deposited',
			parts: [{ type: 'action' as const, value: 'Deposit to Earn' }],
		}
		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [vaultDeposit],
				fallbackEvents: [zoneDeposit],
				knownCall: null,
			}),
		).toEqual([vaultDeposit])
	})

	test('preserves a Zone withdrawal alongside private Earn activity', () => {
		const zoneWithdrawal = {
			type: 'zone withdrawal',
			parts: [{ type: 'action' as const, value: 'Private Zone Withdrawal' }],
		}
		const privateZoneDeposit = {
			type: 'zone deposit',
			parts: [{ type: 'action' as const, value: 'Private Zone Deposit' }],
		}
		const vaultDeposit = {
			type: 'private-assets-deposited',
			parts: [{ type: 'action' as const, value: 'Deposit to Earn' }],
		}
		const zoneDepositActivity = {
			type: 'private-assets-deposited',
			parts: [{ type: 'action' as const, value: 'Private Zone Deposit' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [vaultDeposit, zoneDepositActivity],
				fallbackEvents: [privateZoneDeposit, zoneWithdrawal],
				knownCall: null,
			}),
		).toEqual([zoneWithdrawal, vaultDeposit, zoneDepositActivity])
	})

	test('does not duplicate private Zone activity with a low-level decoded call', () => {
		const decodedCall = {
			type: 'zone encrypted deposit',
			parts: [
				{ type: 'action' as const, value: 'Encrypted Deposit to Zone 1' },
			],
		}
		const privateDeposit = {
			type: 'private-assets-deposited',
			parts: [{ type: 'action' as const, value: 'Private Zone Deposit' }],
		}
		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [privateDeposit],
				fallbackEvents: [decodedCall],
				knownCall: decodedCall,
			}),
		).toEqual([privateDeposit])
	})

	test('does not duplicate a private Zone log when API activity is unavailable', () => {
		const decodedCall = {
			type: 'zone encrypted deposit',
			parts: [
				{ type: 'action' as const, value: 'Encrypted Deposit to Zone 1' },
			],
		}
		const privateDeposit = {
			type: 'zone deposit',
			parts: [{ type: 'action' as const, value: 'Private Zone Deposit' }],
		}
		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [],
				fallbackEvents: [decodedCall, privateDeposit],
				knownCall: decodedCall,
			}),
		).toEqual([privateDeposit])
	})
})

describe('selectTransactionDescriptionEvents for Earn receipts', () => {
	test('prefers one composed Earn flow over generic indexed token activity', () => {
		const earnDeposit = {
			type: 'earn deposit',
			parts: [{ type: 'action' as const, value: 'Deposit to Earn' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [
					{ type: 'mint', parts: [] },
					{ type: 'assets-deposited', parts: [] },
				],
				fallbackEvents: [{ type: 'send', parts: [] }, earnDeposit],
				knownCall: null,
			}),
		).toEqual([earnDeposit])
	})

	test('orders a private Earn flow from source Zone through Earn to destination Zone', () => {
		const zoneDeposit = {
			type: 'zone deposit',
			parts: [{ type: 'action' as const, value: 'Private Zone Deposit' }],
		}
		const earnDeposit = {
			type: 'earn private deposit',
			parts: [{ type: 'action' as const, value: 'Deposit to Earn' }],
		}
		const zoneWithdrawal = {
			type: 'zone withdrawal',
			parts: [{ type: 'action' as const, value: 'Private Zone Withdrawal' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [{ type: 'private-assets-deposited', parts: [] }],
				fallbackEvents: [zoneDeposit, earnDeposit, zoneWithdrawal],
				knownCall: null,
			}),
		).toEqual([zoneWithdrawal, earnDeposit, zoneDeposit])
	})

	test('keeps Earn primary and nests a propAMM swap after it', () => {
		const earnWithdrawal = {
			type: 'earn exact withdrawal',
			parts: [{ type: 'action' as const, value: 'Earn Exact Withdrawal' }],
		}
		const propAmmSwap = {
			type: 'propamm swap',
			parts: [{ type: 'action' as const, value: 'propAMM Swap' }],
		}

		expect(
			selectTransactionDescriptionEvents({
				activityEvents: [{ type: 'transfer', parts: [] }],
				fallbackEvents: [propAmmSwap, earnWithdrawal],
				knownCall: null,
			}),
		).toEqual([earnWithdrawal, propAmmSwap])
	})
})

test('prefers a standalone propAMM swap over generic indexed activity', () => {
	const propAmmSwap = {
		type: 'propamm swap',
		parts: [{ type: 'action' as const, value: 'propAMM Swap' }],
	}

	expect(
		selectTransactionDescriptionEvents({
			activityEvents: [{ type: 'transfer', parts: [] }],
			fallbackEvents: [{ type: 'send', parts: [] }, propAmmSwap],
			knownCall: null,
		}),
	).toEqual([propAmmSwap])
})
