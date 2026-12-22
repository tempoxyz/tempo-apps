import type * as Hex from 'ox/Hex'
import { encodeAbiParameters, encodeEventTopics } from 'viem'
import { Addresses } from 'viem/tempo'
import { describe, expect, it } from 'vitest'
import { Abis } from '#lib/abis'
import {
	accountAddress,
	mockLog,
	mockReceipt,
	recipientAddress,
} from '#lib/demo'
import { parseKnownEvent, parseKnownEvents } from '#lib/domain/known-events'
import { getFeeBreakdown, LineItems } from '#lib/domain/receipt'

const hash = `0x${'7'.repeat(64)}` as const
const topics = encodeEventTopics({
	abi: Abis.tip20,
	eventName: 'Transfer',
	args: { from: accountAddress, to: recipientAddress },
}) as [Hex.Hex, ...Hex.Hex[]]
const data = encodeAbiParameters([{ type: 'uint256' }], [1_000_000n])

const transfer = (log: { topics?: typeof topics; data?: Hex.Hex } = {}) =>
	mockLog({ address: Addresses.pathUsd, topics, data, ...log }, hash)

const getTokenMetadata = () => undefined

describe('logs that match a known event but do not decode', () => {
	it.each([
		['empty data', transfer({ data: '0x' })],
		['truncated data', transfer({ data: '0x01' })],
		['missing indexed topics', transfer({ topics: [topics[0]] })],
	])('skips a log with %s and keeps the rest of the receipt', (_, log) => {
		const valid = mockReceipt([transfer()], accountAddress, hash)
		const mixed = mockReceipt([log, transfer()], accountAddress, hash)

		expect(parseKnownEvent(log)).toBeNull()
		expect(parseKnownEvents(valid)).toHaveLength(1)
		expect(parseKnownEvents(mixed)).toEqual(parseKnownEvents(valid))
		expect(getFeeBreakdown(mixed, { getTokenMetadata })).toEqual([])
		expect(() =>
			LineItems.fromReceipt(mixed, { getTokenMetadata }),
		).not.toThrow()
	})
})
