import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import app from '../src/index.tsx'

/** An in-memory stand-in for the Workers Cache API's `caches.default`. */
function createCache() {
	const entries = new Map<string, Response>()
	return {
		entries,
		match: async (request: Request) => entries.get(request.url)?.clone(),
		put: async (request: Request, response: Response) => {
			entries.set(request.url, response.clone())
		},
	}
}

function tokenList(chainId: number) {
	return {
		name: 'Tempo',
		timestamp: '2026-12-15T00:00:00.000Z',
		version: { major: 1, minor: 0, patch: 0 },
		tokens: [
			{
				chainId,
				address: '0x20c0000000000000000000000000000000000000',
				decimals: 6,
				name: 'pathUSD',
				symbol: 'pathUSD',
			},
		],
	}
}

const env = { TEMPO_API_KEY: 'test-key' } as unknown as Cloudflare.Env

describe('tokenlist cache', () => {
	let cache: ReturnType<typeof createCache>

	beforeEach(() => {
		cache = createCache()
		vi.stubGlobal('caches', { default: cache })
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: URL | RequestInfo) => {
				const chainId = Number(
					new URL(input.toString()).searchParams.get('chainId'),
				)
				return Response.json(tokenList(chainId))
			}),
		)
	})
	afterEach(() => vi.unstubAllGlobals())

	it('serves repeated /lists/all requests from cache', async () => {
		const first = await app.request(
			'https://tokenlist.tempo.xyz/lists/all',
			{},
			env,
		)
		const second = await app.request(
			'https://tokenlist.tempo.xyz/lists/all',
			{},
			env,
		)

		expect(first.status).toBe(200)
		expect(await second.json()).toEqual(await first.json())
		expect(second.headers.get('Cache-Control')).toBe('public, max-age=60')
		// One API read per chain, not per request.
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it('shares the cache between /list and /lists/all', async () => {
		await app.request('https://tokenlist.tempo.xyz/list/4217', {}, env)
		await app.request('https://tokenlist.tempo.xyz/lists/all', {}, env)

		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it('sends the remaining cache lifetime as max-age', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		try {
			vi.setSystemTime(new Date('2026-12-15T00:00:00Z'))
			await app.request('https://tokenlist.tempo.xyz/list/4217', {}, env)

			vi.setSystemTime(new Date('2026-12-15T00:00:45Z'))
			const response = await app.request(
				'https://tokenlist.tempo.xyz/list/4217',
				{},
				env,
			)

			expect(response.headers.get('Cache-Control')).toBe('public, max-age=15')
			expect(fetch).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it('falls back to the API when the cache errors', async () => {
		vi.stubGlobal('caches', {
			default: {
				match: async () => {
					throw new Error('cache unavailable')
				},
				put: async () => {
					throw new Error('cache unavailable')
				},
			},
		})
		vi.spyOn(console, 'warn').mockImplementation(() => {})

		const response = await app.request(
			'https://tokenlist.tempo.xyz/list/4217',
			{},
			env,
		)

		expect(response.status).toBe(200)
		expect(response.headers.get('Cache-Control')).toBe('public, max-age=60')
	})

	it('does not cache a failed read or a partial list', async () => {
		vi.mocked(fetch).mockImplementation(async (input) => {
			const chainId = Number(
				new URL(input.toString()).searchParams.get('chainId'),
			)
			if (chainId === 4217) return new Response('rate limited', { status: 429 })
			return Response.json(tokenList(chainId))
		})

		const response = await app.request(
			'https://tokenlist.tempo.xyz/lists/all',
			{},
			env,
		)
		expect(response.headers.get('Cache-Control')).toBe('no-store')
		expect([...cache.entries.keys()]).not.toContain(
			'https://tokenlist.tempo.xyz/__cache/tokenlist/4217',
		)

		const list = await app.request(
			'https://tokenlist.tempo.xyz/list/4217',
			{},
			env,
		)
		expect(list.status).toBe(404)
		expect(fetch).toHaveBeenCalledTimes(4)
	})
})
