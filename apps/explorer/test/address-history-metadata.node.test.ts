import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	buildTokenMetadataLookup,
	MAX_METADATA_TOKENS,
	METADATA_CONCURRENCY,
} from '#lib/server/address-history'

const { getMetadata } = vi.hoisted(() => ({ getMetadata: vi.fn() }))

vi.mock('wagmi/tempo', async (importOriginal) => {
	const original = await importOriginal<typeof import('wagmi/tempo')>()
	return {
		...original,
		Actions: {
			...original.Actions,
			token: { ...original.Actions.token, getMetadata },
		},
	}
})
vi.mock('#wagmi.config', () => ({
	getTempoChain: () => ({ id: 4217 }),
	getWagmiConfig: () => ({}),
}))
vi.mock('#lib/server/tempo-api', () => ({ api: {} }))

const token = (n: number) =>
	`0x20c0${n.toString(16).padStart(36, '0')}` as `0x${string}`
const row = (addresses: string[]) =>
	({
		meta: {
			receipt: {
				logs: addresses.map((address) => ({ address, topics: [], data: '0x' })),
			},
		},
	}) as never
const range = (start: number, count: number) =>
	Array.from({ length: count }, (_, i) => token(start + i))

let inFlight = 0
let peak = 0

beforeEach(() => {
	inFlight = 0
	peak = 0
	getMetadata.mockReset()
	getMetadata.mockImplementation(async (_config, { token }) => {
		inFlight++
		peak = Math.max(peak, inFlight)
		await new Promise((resolve) => setTimeout(resolve, 1))
		inFlight--
		return { symbol: token }
	})
})

describe('buildTokenMetadataLookup', () => {
	it('limits lookups and concurrency for a page with many tokens', async () => {
		await buildTokenMetadataLookup([row(range(1, 500))])

		expect(getMetadata).toHaveBeenCalledTimes(MAX_METADATA_TOKENS)
		expect(peak).toBe(METADATA_CONCURRENCY)
	})

	it('resolves the other rows when one row has many tokens', async () => {
		const others = range(1000, 9)
		const lookup = await buildTokenMetadataLookup([
			row(range(1, 500)),
			...others.map((address) => row([address])),
		])

		for (const address of others)
			expect(lookup(address)).toEqual({ symbol: address })
		expect(lookup(token(500))).toBeUndefined()
		expect(getMetadata).toHaveBeenCalledTimes(MAX_METADATA_TOKENS)
	})

	it('looks up each token once, whatever its casing', async () => {
		const address = token(0xabc)
		const upper = `0x${address.slice(2).toUpperCase()}` as `0x${string}`
		const lookup = await buildTokenMetadataLookup([
			row([address, upper]),
			row([upper]),
		])

		expect(getMetadata).toHaveBeenCalledTimes(1)
		expect(lookup(upper)).toEqual({ symbol: address })
	})

	it('keeps the other tokens when one lookup fails', async () => {
		getMetadata.mockRejectedValueOnce(new Error('failed'))
		const lookup = await buildTokenMetadataLookup([row([token(1), token(2)])])

		expect(lookup(token(1))).toBeUndefined()
		expect(lookup(token(2))).toEqual({ symbol: token(2) })
	})
})
