import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getTransfers } = vi.hoisted(() => ({ getTransfers: vi.fn() }))

vi.mock('@tanstack/react-start', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tanstack/react-start')>()),
	createServerFn: () => ({
		inputValidator: (validate: (data: unknown) => unknown) => ({
			handler:
				(handler: (input: { data: unknown }) => unknown) =>
				(input: { data: unknown }) =>
					handler({ data: validate(input.data) }),
		}),
	}),
}))

vi.mock('#lib/server/tempo-api', () => ({
	api: { v1: { transfers: { $get: getTransfers } } },
}))

vi.mock('#wagmi.config.ts', () => ({
	getWagmiConfig: () => ({ state: { chainId: 4217 } }),
}))

import { fetchAccountTransfers } from '#lib/server/token'

const account = '0x286ad6cfc7279c8a6d86d15dcefcb77a65aa7e92'
const spoofedToken = '0x0000000000000000000000000000000000abcdef'

describe('account transfer currency metadata', () => {
	beforeEach(() => {
		getTransfers.mockReset()
	})

	it('passes through token currency metadata from the API response', async () => {
		getTransfers.mockResolvedValue(
			Response.json({
				data: [
					{
						id: 'tx-1',
						sender: account,
						recipient: '0x0000000000000000000000000000000000000001',
						sourceAmount: { baseUnits: '1000000' },
						transactionHash: '0xabc',
						blockNumber: 100,
						timestamp: '2026-01-01T00:00:00Z',
						sourceToken: {
							address: spoofedToken,
							symbol: 'FAKE',
							decimals: 6,
							currency: 'USD',
						},
					},
				],
				nextCursor: null,
				meta: { totalCount: 1, totalCountCapped: false },
			}),
		)

		const result = await fetchAccountTransfers({
			data: { account, page: 1, limit: 10 },
		})

		// The server function returns whatever currency metadata the API provides.
		// The UI layer (address/$address.tsx) gates this through isTokenListed
		// before passing it to TransferAmountCell, so unlisted tokens never
		// display fiat formatting — this is the defence against spoofed metadata.
		expect(result.transfers).toHaveLength(1)
		expect(result.transfers[0].token).toEqual({
			address: spoofedToken,
			symbol: 'FAKE',
			decimals: 6,
			currency: 'USD',
		})
	})

	it('returns currency metadata for legitimate listed tokens', async () => {
		const listedToken = '0x20c0000000000000000000000000000000000001'
		getTransfers.mockResolvedValue(
			Response.json({
				data: [
					{
						id: 'tx-2',
						sender: '0x0000000000000000000000000000000000000001',
						recipient: account,
						sourceAmount: { baseUnits: '5000000' },
						transactionHash: '0xdef',
						blockNumber: 200,
						timestamp: '2026-01-02T00:00:00Z',
						sourceToken: {
							address: listedToken,
							symbol: 'USDC',
							decimals: 6,
							currency: 'USD',
						},
					},
				],
				nextCursor: null,
				meta: { totalCount: 1, totalCountCapped: false },
			}),
		)

		const result = await fetchAccountTransfers({
			data: { account, page: 1, limit: 10 },
		})

		expect(result.transfers[0].token.currency).toBe('USD')
	})
})
