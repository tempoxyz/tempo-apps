import { describe, expect, it } from 'vitest'
import { encodeAbiParameters, encodeEventTopics, zeroHash } from 'viem'
import { Abis } from '#lib/abis'
import { mockLog } from '#lib/demo'
import { parseKnownEvent } from '#lib/domain/known-events'
import { renderReceiptText } from '#lib/domain/receipt-text'

const account = '0xb87e305ed30299dd2d5059b69fb2b6e12726f088'
const alice = '0xeb10ba0c02728206286f1a3607bcd3198c420670'
const bob = '0x405fa5610a91619a155d94cc107fac818fb756b1'
const owners = [
	{ owner: alice, weight: 2 },
	{ owner: bob, weight: 1 },
] as const
const ownersParam = {
	type: 'tuple[]',
	components: [
		{ type: 'address', name: 'owner' },
		{ type: 'uint8', name: 'weight' },
	],
} as const
const salt = `0x${'11'.repeat(32)}` as const

describe('configurable account events', () => {
	it('describes an upgrade with its threshold and weighted signers', () => {
		const log = mockLog({
			address: '0xaacc000000000000000000000000000000000000',
			topics: encodeEventTopics({
				abi: Abis.configurableAccount,
				eventName: 'AccountUpgraded',
				args: { account, commitment: `0x${'22'.repeat(32)}` },
			}),
			data: encodeAbiParameters(
				[{ type: 'bytes32' }, { type: 'uint8' }, ownersParam],
				[salt, 2, owners],
			),
		})
		expect(parseKnownEvent(log)).toMatchObject({
			type: 'account upgraded',
			parts: [
				{ type: 'action', value: 'Upgrade Account' },
				{ type: 'account' },
				{ type: 'text', value: 'to threshold 2 of weight 3' },
			],
			note: [
				['Version', { type: 'text', value: '1' }],
				['Threshold', { type: 'number', value: 2 }],
				['Signer (weight 2)', { type: 'account' }],
				['Signer (weight 1)', { type: 'account' }],
			],
		})
	})

	it('preserves a signer update version above Number.MAX_SAFE_INTEGER', () => {
		const log = mockLog({
			address: '0xaacc000000000000000000000000000000000000',
			topics: encodeEventTopics({
				abi: Abis.configurableAccount,
				eventName: 'ConfigurableAccountConfigUpdated',
				args: { account },
			}),
			data: encodeAbiParameters(
				[
					{ type: 'bytes32' },
					{ type: 'uint64' },
					{ type: 'uint8' },
					ownersParam,
				],
				[salt, 9_007_199_254_740_993n, 1, owners],
			),
		})
		const event = parseKnownEvent(log)
		if (!event) throw new Error('Expected a signer update')
		const receipt = renderReceiptText(
			{
				block: { timestamp: 1_790_884_010n },
				receipt: {
					blockNumber: 1n,
					from: account,
					status: 'success',
					transactionHash: zeroHash,
				},
			},
			{ events: [event], fee: 0, feeBreakdown: [], feeDisplay: '0' },
		)
		expect(receipt).toContain('VERSION: 9007199254740993')
		expect(event).toMatchObject({
			type: 'account config updated',
			parts: [
				{ type: 'action', value: 'Update Account Config' },
				{ type: 'account' },
				{ type: 'text', value: 'to threshold 1 of weight 3' },
			],
			note: [
				['Version', { type: 'text', value: '9007199254740993' }],
				['Threshold', { type: 'number', value: 1 }],
				['Signer (weight 2)', { type: 'account' }],
				['Signer (weight 1)', { type: 'account' }],
			],
		})
	})

	it('ignores the same events from any other contract', () => {
		const log = mockLog({
			address: '0x1111111111111111111111111111111111111111',
			topics: encodeEventTopics({
				abi: Abis.configurableAccount,
				eventName: 'AccountUpgraded',
				args: { account, commitment: `0x${'22'.repeat(32)}` },
			}),
			data: encodeAbiParameters(
				[{ type: 'bytes32' }, { type: 'uint8' }, ownersParam],
				[salt, 2, owners],
			),
		})
		expect(parseKnownEvent(log)?.type).not.toBe('account upgraded')
	})
})
