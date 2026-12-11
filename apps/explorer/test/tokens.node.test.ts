import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchTokens } from '#lib/server/tokens'

const { getTokens, getBlocks, readContracts } = vi.hoisted(() => ({
	getTokens: vi.fn(),
	getBlocks: vi.fn(),
	readContracts: vi.fn(),
}))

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
	api: { v1: { tokens: { $get: getTokens }, blocks: { $get: getBlocks } } },
}))
vi.mock('#wagmi.config.ts', () => ({ getWagmiConfig: () => ({}) }))
vi.mock('wagmi/actions', () => ({ getChainId: () => 4217, readContracts }))

const token = (id: number, holderCount: number) => ({
	address: `0x${id.toString(16).padStart(40, '0')}`,
	name: `Token ${id}`,
	symbol: `T${id}`,
	currency: 'USD',
	decimals: 6,
	holderCount,
	transferStats: { firstAt: '2026-01-01T00:00:00Z' },
})

beforeEach(() => {
	vi.resetAllMocks()
	getTokens.mockResolvedValue(
		Response.json({ data: [token(1, 10), token(2, 30), token(3, 20)] }),
	)
	readContracts.mockResolvedValue([
		{ status: 'success', result: 1234567n },
		{ status: 'success', result: 0n },
	])
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe('token list supplies', () => {
	it('batches only the requested page after sorting and preserves decimals', async () => {
		const result = await fetchTokens({ data: { page: 2, limit: 1 } })
		expect(readContracts).toHaveBeenCalledOnce()
		const contracts = readContracts.mock.calls[0]?.[1].contracts
		expect(contracts).toHaveLength(1)
		expect(contracts[0]).toMatchObject({
			address: token(3, 20).address,
			functionName: 'totalSupply',
		})
		expect(result.total).toBe(3)
		expect(result.tokens[0]).toMatchObject({
			symbol: 'T3',
			totalSupply: '1234567',
			decimals: 6,
		})
	})
	it('preserves zero and leaves individual failed reads unavailable', async () => {
		readContracts.mockResolvedValue([
			{ status: 'success', result: 0n },
			{ status: 'failure', error: new Error('reverted') },
		])
		const result = await fetchTokens({ data: { page: 1, limit: 2 } })
		expect(result.tokens.map((item) => item.totalSupply)).toEqual([
			'0',
			undefined,
		])
	})
	it('keeps the list available if the supply batch fails', async () => {
		readContracts.mockRejectedValue(new Error('RPC unavailable'))
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			const result = await fetchTokens({ data: { page: 1, limit: 2 } })
			expect(result.tokens).toHaveLength(2)
			expect(
				result.tokens.every((item) => item.totalSupply === undefined),
			).toBe(true)
		} finally {
			error.mockRestore()
		}
	})
	it('bounds hung RPC reads and starts the genesis lookup in parallel', async () => {
		vi.useFakeTimers()
		vi.spyOn(console, 'error').mockImplementation(() => {})
		getTokens.mockResolvedValue(
			Response.json({
				data: [
					{
						...token(1, 10),
						address: '0x20c0000000000000000000000000000000000000',
						transferStats: null,
					},
				],
			}),
		)
		let resolveGenesis!: (response: Response) => void
		getBlocks.mockReturnValue(
			new Promise<Response>((resolve) => {
				resolveGenesis = resolve
			}),
		)
		let rejectSupply!: (error: Error) => void
		readContracts.mockReturnValue(
			new Promise((_, reject) => {
				rejectSupply = reject
			}),
		)
		const resultPromise = fetchTokens({ data: { page: 1, limit: 2 } })
		await vi.advanceTimersByTimeAsync(0)
		expect(readContracts).toHaveBeenCalledOnce()
		expect(getBlocks).toHaveBeenCalledOnce()
		resolveGenesis(
			Response.json({ data: [{ timestamp: '2026-01-01T00:00:00Z' }] }),
		)
		await vi.advanceTimersByTimeAsync(1_500)
		const result = await resultPromise
		expect(result.tokens[0]?.totalSupply).toBeUndefined()
		expect(result.tokens[0]?.createdAt).toBeDefined()
		expect(vi.getTimerCount()).toBe(0)
		// A rejection after the deadline is still handled by Promise.race.
		rejectSupply(new Error('late RPC failure'))
		await vi.advanceTimersByTimeAsync(0)
	})
	it('clears the deadline when the supply read completes promptly', async () => {
		vi.useFakeTimers()
		const result = await fetchTokens({ data: { page: 1, limit: 2 } })
		expect(result.tokens[0]?.totalSupply).toBe('1234567')
		expect(vi.getTimerCount()).toBe(0)
	})
	it('does not read supplies for an empty page', async () => {
		const result = await fetchTokens({ data: { page: 5, limit: 2 } })
		expect(result.tokens).toEqual([])
		expect(readContracts).not.toHaveBeenCalled()
	})
})
