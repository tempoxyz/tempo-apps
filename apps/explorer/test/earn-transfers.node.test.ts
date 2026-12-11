import { beforeEach, describe, expect, test, vi } from 'vitest'

const account = '0x6ea2af3b1e68848291122dd512d5e952073147a0'
const share = '0x20c000000000000000000000baac91f6ca72f768'
const vault = '0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f'
const distributor = '0x53be019722acea7fff9091f15cb383b4e6dbb0c7'
const stranger = '0x00000000000000000000000000000000000000aa'

const openPosition = {
	assetAmount: { amount: '28194864', currency: 'USD', decimals: 6 },
	shareAmount: { amount: '14053342', decimals: 6 },
	shareToken: { address: share },
	vaultAddress: vault,
}
let positions: unknown[] = [openPosition]

vi.mock('#lib/server/address-balances', () => ({
	fetchEarnPositions: async () => positions,
}))

const { annotateEarnTransfers } = await import('#lib/server/earn-transfers')

describe('Earn transfers on the Transfers tab', () => {
	beforeEach(() => {
		positions = [openPosition]
	})

	test('labels a known distributor payout as interest and values shares at the vault rate', async () => {
		const [interest, gift, redemption] = await annotateEarnTransfers(
			account,
			4217,
			[
				{
					from: distributor,
					to: account,
					value: '1734',
					token: { address: share },
				},
				{
					from: stranger,
					to: account,
					value: '1000000',
					token: { address: share },
				},
				{
					from: account,
					to: vault,
					value: '249334',
					token: { address: share },
				},
			] as never,
		)
		expect(interest?.kind).toBe('earn-interest')
		expect(interest?.valuation).toEqual({
			value: '3478',
			currency: 'USD',
			decimals: 6,
		})
		// Shares from anyone else are not interest, even a contract claiming the vault.
		expect(gift?.kind).toBeUndefined()
		expect(redemption?.kind).toBeUndefined()
		expect(redemption?.valuation?.value).toBe('500232')
	})

	test('past interest keeps its label after the position is closed', async () => {
		const payout = {
			from: distributor,
			to: account,
			value: '1734',
			token: { address: share },
		}
		positions = [{ ...openPosition, shareAmount: { amount: '0', decimals: 6 } }]
		const [closed] = await annotateEarnTransfers(account, 4217, [
			payout,
		] as never)
		expect(closed?.kind).toBe('earn-interest')
		expect(closed?.valuation).toBeUndefined()

		positions = []
		const [omitted] = await annotateEarnTransfers(account, 4217, [
			payout,
		] as never)
		expect(omitted?.kind).toBe('earn-interest')
	})

	test('a malformed position does not break the transfers', async () => {
		positions = [
			{
				...openPosition,
				assetAmount: { ...openPosition.assetAmount, amount: '1.5' },
			},
		]
		const rows = [
			{
				from: stranger,
				to: account,
				value: '1000',
				token: { address: stranger },
			},
		]
		await expect(
			annotateEarnTransfers(account, 4217, rows as never),
		).resolves.toEqual(rows)
	})

	test('a token other than the distributor share is not interest', async () => {
		positions = []
		const [fake] = await annotateEarnTransfers(account, 4217, [
			{
				from: distributor,
				to: account,
				value: '1734',
				token: { address: stranger },
			},
		] as never)
		expect(fake?.kind).toBeUndefined()
	})
})
