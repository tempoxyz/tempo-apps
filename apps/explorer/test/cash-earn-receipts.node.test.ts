import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { toPastTenseEvent } from '#lib/domain/action-label'
import { type KnownEvent, parseKnownEvents } from '#lib/domain/known-events'
import { selectTransactionDescriptionEvents } from '#lib/domain/transaction-activities'

/** Real mainnet receipts exported from explore.tempo.xyz/receipt/<hash>.json. */
function describeFixture(
	name: string,
	holder?: `0x${string}`,
	emitter?: (address: string) => string,
	editLogs?: (logs: Record<string, unknown>[]) => Record<string, unknown>[],
): string[] {
	const json = JSON.parse(
		readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'),
		(_key, value) =>
			typeof value === 'string' && /^\d+#__bigint$/.test(value)
				? BigInt(value.split('#')[0])
				: value,
	)
	const receipt = {
		...json.receipt,
		logs: (editLogs ?? ((logs) => logs))(json.receipt.logs).map(
			(log: Record<string, unknown>) => ({
				...log,
				address: emitter ? emitter(log.address as string) : log.address,
				logIndex: Number(log.logIndex),
			}),
		),
	}
	return selectTransactionDescriptionEvents({
		activityEvents: [],
		fallbackEvents: parseKnownEvents(receipt, {
			transaction: json.transaction,
			holder,
		}),
		knownCall: null,
	})
		.map(toPastTenseEvent)
		.map((event: KnownEvent) =>
			event.parts
				.filter((part) => part.type === 'action')
				.map((part) => part.value)
				.join(' '),
		)
}

describe('Tempo Cash Earn receipts', () => {
	test('a legacy Earn withdrawal without a card event keeps its withdrawal label', () => {
		expect(describeFixture('cash-card-earn')).toEqual(['Withdrew from Earn'])
	})

	test('look-alike token logs do not make a card payment', () => {
		expect(
			describeFixture('cash-card-earn', undefined, (address) =>
				address.toLowerCase().startsWith('0x20c0')
					? '0x1111111111111111111111111111111111111111'
					: address,
			),
		).not.toContain('Card Payment')
	})

	test('daily interest shows the holder their own share', () => {
		expect(
			describeFixture(
				'earn-reward-batches',
				'0x6ea2af3b1e68848291122dd512d5e952073147a0',
			),
		).toEqual(['Earned Interest'])
	})

	test('batches from an unknown contract do not count as holder interest', () => {
		const known = '0x53be019722acea7fff9091f15cb383b4e6dbb0c7'
		expect(
			describeFixture(
				'earn-reward-batches',
				'0x6ea2af3b1e68848291122dd512d5e952073147a0',
				(address) =>
					address.toLowerCase() === known
						? '0x2222222222222222222222222222222222222222'
						: address,
			),
		).not.toContain('Earned Interest')
	})

	test('a foreign token log from the distributor does not hide the interest', () => {
		const share = '0x20c000000000000000000000baac91f6ca72f768'
		expect(
			describeFixture(
				'earn-reward-batches',
				'0x6ea2af3b1e68848291122dd512d5e952073147a0',
				undefined,
				(logs) => {
					const first = logs.find(
						(log) => (log.address as string).toLowerCase() === share,
					)
					return [
						{
							...first,
							address: '0x3333333333333333333333333333333333333333',
							logIndex: '0',
						},
						...logs,
					]
				},
			),
		).toEqual(['Earned Interest'])
	})

	test('a payout outside every batch does not hide the batches', () => {
		const holder = '0x6ea2af3b1e68848291122dd512d5e952073147a0'
		const share = '0x20c000000000000000000000baac91f6ca72f768'
		const topic = (address: string) => `0x${address.slice(2).padStart(64, '0')}`
		expect(
			describeFixture('earn-reward-batches', holder, undefined, (logs) => {
				// Move the holder's payout after the last batch.
				const payout = logs.find(
					(log) =>
						(log.address as string).toLowerCase() === share &&
						(log.topics as string[])[2]?.toLowerCase() === topic(holder),
				)
				const last = Math.max(...logs.map((log) => Number(log.logIndex)))
				return [
					...logs.filter((log) => log !== payout),
					{ ...payout, logIndex: String(last + 1) },
				]
			}),
		).toEqual(['Distributed Earn Rewards', 'Distributed Earn Rewards'])
	})

	test('a receipt with thousands of forged batches stays fast to describe', () => {
		const known = '0x53be019722acea7fff9091f15cb383b4e6dbb0c7'
		const forged = '0x2222222222222222222222222222222222222222'
		const started = performance.now()
		const labels = describeFixture(
			'earn-reward-batches',
			'0x6ea2af3b1e68848291122dd512d5e952073147a0',
			(address) => (address.toLowerCase() === known ? forged : address),
			(logs) => {
				const batch = logs.find(
					(log) => (log.address as string).toLowerCase() === known,
				)
				if (!batch) throw new Error('fixture has no batch log')
				return [
					...logs,
					...Array.from({ length: 3000 }, (_, index) => ({
						...batch,
						logIndex: logs.length + index,
					})),
				]
			},
		)
		expect(labels).toContain('Distributed Earn Rewards')
		expect(performance.now() - started).toBeLessThan(2000)
	})

	test('without a holder the receipt keeps the operator batches', () => {
		expect(describeFixture('earn-reward-batches')).toEqual([
			'Distributed Earn Rewards',
			'Distributed Earn Rewards',
		])
	})
})
