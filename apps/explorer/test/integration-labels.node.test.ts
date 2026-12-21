import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getTempoEnv } from '#lib/env'
import {
	getIntegrationLabels,
	readIntegrationLabels,
} from '#lib/server/integration-labels'
import { searchKnownContracts } from '#routes/api/search'

vi.mock('#lib/env', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/env')>()),
	getTempoEnv: vi.fn(() => 'mainnet'),
}))

const address = '0xabababababababababababababababababababab'
const manifest = 'integration-list-main/protocols/example/manifest.toml'
const labels = `[addresses.mainnet]
"0xABababababababababababababababababababab" = "Example Pool"
"0x20fc000000000000000000000000000000000000" = "Wrong Factory"
"0x0000000000000000000000000000000000000001" = "Wrong Precompile"
[addresses.moderato]
"${address}" = "Test Pool"`
const archive = zipSync({
	[manifest]: strToU8(labels),
	'integration-list-main/protocols/other/manifest.toml':
		strToU8('[forge]\ngas=true'),
	'integration-list-main/ignored/manifest.toml': strToU8('not TOML'),
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('integration labels', () => {
	it('isolates networks, preserves system names and searches names and prefixes', () => {
		const { mainnet, moderato } = readIntegrationLabels(archive)
		expect(mainnet).toEqual({ [address]: 'Example Pool' })
		expect(moderato).toEqual({ [address]: 'Test Pool' })
		for (const query of ['example pool', '0xabab']) {
			const results = searchKnownContracts(query, mainnet)
			expect(results).toHaveLength(1)
			expect(results[0].address.toLowerCase()).toBe(address)
			expect(results[0].label).toBe('Example Pool')
			expect(results[0].category).toBeUndefined()
		}
		expect(searchKnownContracts('example pool', moderato)).toEqual([])
	})

	it('rejects malformed, oversized or conflicting labels', () => {
		for (const invalid of [
			labels.replace('Example Pool', 'A\u202eB'),
			labels.replace(address, '0xbad'),
			' '.repeat(16385),
		]) {
			expect(() =>
				readIntegrationLabels(zipSync({ [manifest]: strToU8(invalid) })),
			).toThrow()
		}
		expect(() =>
			readIntegrationLabels(
				zipSync({
					[manifest]: strToU8(labels),
					[manifest.replace('/example/', '/other/')]: strToU8(labels),
				}),
			),
		).toThrow('Duplicate integration address')
	})

	it('refreshes only from main, serves the last good snapshot on failure and isolates devnet', async () => {
		vi.useFakeTimers()
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response(archive))
			.mockResolvedValueOnce(new Response('', { status: 503 }))
		vi.stubGlobal('fetch', fetch)
		vi.spyOn(console, 'error').mockImplementation(() => {})
		vi.mocked(getTempoEnv).mockReturnValue('mainnet')
		expect(await getIntegrationLabels()).toEqual({ [address]: 'Example Pool' })
		expect(fetch.mock.calls[0][0]).toBe(
			'https://codeload.github.com/tempoxyz/integration-list/zip/refs/heads/main',
		)
		vi.mocked(getTempoEnv).mockReturnValue('testnet')
		expect(await getIntegrationLabels()).toEqual({ [address]: 'Test Pool' })
		vi.mocked(getTempoEnv).mockReturnValue('devnet')
		expect(await getIntegrationLabels()).toEqual({})
		expect(fetch).toHaveBeenCalledTimes(1)
		vi.advanceTimersByTime(301000)
		vi.mocked(getTempoEnv).mockReturnValue('mainnet')
		expect(await getIntegrationLabels()).toEqual({ [address]: 'Example Pool' })
		expect(fetch).toHaveBeenCalledTimes(2)
	})
})
