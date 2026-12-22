import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	fetchExecutionPanel,
	fetchPrestatePanel,
	fetchTracePanel,
	MAX_BATCH_CALLS,
	MAX_SIMULATION_CALLDATA_BYTES,
	SimulationRequestSchema,
} from '#routes/api/simulate'
import { MAX_SIMULATION_GAS } from '#lib/domain/simulate-calls'

const validRequest = {
	chainId: 42431,
	from: '0x0000000000000000000000000000000000000001',
	to: '0x20c0000000000000000000000000000000000001',
	data: '0x06fdde03',
	value: '0',
	gas: '50000000',
	block: 'latest',
}

describe('simulation request validation', () => {
	it('accepts a valid call', () => {
		expect(SimulationRequestSchema.safeParse(validRequest).success).toBe(true)
	})

	it('rejects malformed addresses and numeric fields', () => {
		expect(
			SimulationRequestSchema.safeParse({
				...validRequest,
				to: '0x1234',
				gas: '-1',
			}).success,
		).toBe(false)
	})

	it('rejects oversized calldata', () => {
		const data = `0x${'00'.repeat(MAX_SIMULATION_CALLDATA_BYTES + 1)}`
		expect(
			SimulationRequestSchema.safeParse({ ...validRequest, data }).success,
		).toBe(false)
	})
})

describe('simulation gas', () => {
	const call = { to: validRequest.to, data: validRequest.data, value: '0' }

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
	})

	/** Gas of each call as sent to the node, per panel. */
	async function sentGas(overrides: { gas: string; calls?: unknown[] }) {
		vi.stubEnv('VITE_TEMPO_ENV', 'testnet')
		const sent: Record<string, bigint[]> = {}
		let panel = ''
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) => {
				const { method, params } = JSON.parse(String(init.body))
				const calls =
					method === 'eth_simulateV1'
						? params[0].blockStateCalls[0].calls
						: params[0][0].transactions
				sent[panel] = calls.map((item: { gas: string }) => BigInt(item.gas))
				const result =
					method === 'eth_simulateV1'
						? [
								{
									calls: calls.map(() => ({
										status: '0x1',
										gasUsed: '0x1',
										returnData: '0x',
									})),
								},
							]
						: [[]]
				return Response.json({ jsonrpc: '2.0', id: 1, result })
			}),
		)
		const input = SimulationRequestSchema.parse({
			...validRequest,
			...overrides,
		})
		const signal = new AbortController().signal
		panel = 'trace'
		await fetchTracePanel(input, signal)
		panel = 'prestate'
		await fetchPrestatePanel(input, signal)
		panel = 'execution'
		await fetchExecutionPanel(input, signal)
		return sent
	}

	it('caps a single call at the block gas limit', async () => {
		const gas = [MAX_SIMULATION_GAS]
		expect(
			await sentGas({ gas: (MAX_SIMULATION_GAS * 10n).toString() }),
		).toEqual({ trace: gas, prestate: gas, execution: gas })
	})

	it('shares one block between the calls of a full batch', async () => {
		const gas = Array(MAX_BATCH_CALLS).fill(
			MAX_SIMULATION_GAS / BigInt(MAX_BATCH_CALLS),
		)
		expect(
			await sentGas({
				gas: MAX_SIMULATION_GAS.toString(),
				calls: Array(MAX_BATCH_CALLS).fill(call),
			}),
		).toEqual({ trace: gas, prestate: gas, execution: gas })
	})

	it('keeps gas that already fits', async () => {
		const gas = [100_000n, 100_000n]
		expect(await sentGas({ gas: '100000', calls: [call, call] })).toEqual({
			trace: gas,
			prestate: gas,
			execution: gas,
		})
	})
})
