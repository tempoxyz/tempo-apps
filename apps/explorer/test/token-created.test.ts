import { encodeAbiParameters, encodeEventTopics, zeroHash } from 'viem'
import type * as Hex from 'ox/Hex'
import { Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vitest'
import { Abis } from '#lib/abis'
import {
	accountAddress,
	getTokenMetadata,
	mockLog,
	mockReceipt,
	recipientAddress,
	userTokenAddress,
} from '#lib/demo'
import { parseKnownEvent, parseKnownEvents } from '#lib/domain/known-events'
import { LineItems } from '#lib/domain/receipt'

const hash = `0x${'4'.repeat(64)}` as const

function tokenCreatedLog(address: `0x${string}`) {
	return mockLog(
		{
			address,
			topics: encodeEventTopics({
				abi: Abis.tip20Factory,
				eventName: 'TokenCreated',
				args: { token: userTokenAddress },
			}) as [Hex.Hex, ...Hex.Hex[]],
			data: encodeAbiParameters(
				[
					{ type: 'string' },
					{ type: 'string' },
					{ type: 'string' },
					{ type: 'address' },
					{ type: 'address' },
					{ type: 'bytes32' },
				],
				['Test', 'TEST', 'USD', userTokenAddress, accountAddress, zeroHash],
			),
		},
		hash,
	)
}

describe('TokenCreated', () => {
	test('describes tokens created by the TIP-20 factory', () => {
		const log = tokenCreatedLog(Addresses.tip20Factory)
		const receipt = mockReceipt([log], accountAddress, hash)

		expect(parseKnownEvent(log)?.type).toBe('create token')
		expect(
			parseKnownEvents(receipt, { getTokenMetadata }).map(({ type }) => type),
		).toEqual(['create token'])
		expect(
			LineItems.fromReceipt(receipt, { getTokenMetadata }).main[0]?.ui.left,
		).toBe('Create Token (TEST)')
	})

	test('ignores the event from any other contract', () => {
		const log = tokenCreatedLog(recipientAddress)
		const receipt = mockReceipt([log], accountAddress, hash)

		expect(parseKnownEvent(log)).toBeNull()
		expect(parseKnownEvents(receipt, { getTokenMetadata })).toEqual([])
		expect(
			LineItems.fromReceipt(receipt, { getTokenMetadata }).main.map(
				({ ui }) => ui.left,
			),
		).not.toContain('Create Token (TEST)')
	})
})
