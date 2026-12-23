import { afterEach, describe, expect, it, vi } from 'vitest'
import { getTempoEnv } from '#lib/env'
import { getProject } from '#lib/integrations'
import {
	getIntegrations,
	parseIntegrations,
	shortLabel,
} from '#lib/server/integrations'
import { searchKnownContracts, searchProjects } from '#routes/api/search'

vi.mock('#lib/env', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/env')>()),
	getTempoEnv: vi.fn(() => 'mainnet'),
}))

const pool = `0x${'ab'.repeat(20)}`
const oracle = `0x${'cd'.repeat(20)}`
const source = {
	repo: 'https://github.com/example/protocol',
	rev: 'a'.repeat(40),
	path: 'src/Pool.sol',
}
const registry = (entries: Record<string, unknown>, project = {}) => ({
	version: 1,
	projects: {
		example: {
			display_name: 'Example Protocol',
			repo: source.repo,
			networks: { mainnet: entries, moderato: { [oracle]: { label: 'Test' } } },
			...project,
		},
	},
})
const pools = (entry: object) =>
	parseIntegrations(registry({ [pool]: entry }), 'mainnet').contracts[pool]

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('parseIntegrations', () => {
	it('reads one network with its project', () => {
		const entries = {
			[pool]: { label: 'Example Pool', source },
			[oracle]: { label: 'Example Oracle' },
		}
		expect(parseIntegrations(registry(entries), 'mainnet')).toEqual({
			projects: {
				example: { displayName: 'Example Protocol', repo: source.repo },
			},
			contracts: {
				[pool]: { label: 'Example Pool', project: 'example', source },
				[oracle]: { label: 'Example Oracle', project: 'example' },
			},
		})
		expect(parseIntegrations(registry(entries), 'moderato').contracts).toEqual({
			[oracle]: { label: 'Test', project: 'example' },
		})
	})

	it.each([
		[
			'uppercase address',
			{ [pool.toUpperCase().replace('0X', '0x')]: { label: 'Pool' } },
		],
		['short address', { '0xabab': { label: 'Pool' } }],
		['control character in label', { [pool]: { label: 'A\u202eB' } }],
		['trailing space in label', { [pool]: { label: 'Pool ' } }],
		['missing label', { [pool]: {} }],
		[
			'system contract',
			{ '0x20fc000000000000000000000000000000000000': { label: 'Pool' } },
		],
	])('skips %s', (_, entries) => {
		expect(parseIntegrations(registry(entries), 'mainnet')).toEqual({
			projects: {},
			contracts: {},
		})
	})

	it.each([
		['http repo', { repo: 'http://github.com/example/protocol' }],
		['other host', { repo: 'https://gitlab.com/example/protocol' }],
		['short rev', { rev: 'abc1234' }],
		['parent path', { path: '../../x' }],
		['absolute path', { path: '/src/Pool.sol' }],
	])('drops a source with %s', (_, change) => {
		expect(pools({ label: 'Pool', source: { ...source, ...change } })).toEqual({
			label: 'Pool',
			project: 'example',
		})
	})

	it.each([
		[
			'unknown version',
			{ ...registry({ [pool]: { label: 'Pool' } }), version: 2 },
		],
		[
			'invalid project name',
			{
				version: 1,
				projects: {
					Example: registry({ [pool]: { label: 'Pool' } }).projects.example,
				},
			},
		],
		[
			'invalid display name',
			registry({ [pool]: { label: 'Pool' } }, { display_name: '' }),
		],
		['non-object', 'registry'],
	])('ignores %s', (_, data) => {
		expect(parseIntegrations(data, 'mainnet')).toEqual({
			projects: {},
			contracts: {},
		})
	})

	it('drops a non-GitHub project repo and keeps the first project of a duplicate address', () => {
		const data = registry(
			{ [pool]: { label: 'Pool' } },
			{ repo: 'https://example.com' },
		)
		data.projects = {
			...data.projects,
			other: { ...data.projects.example, display_name: 'Other' },
		}
		expect(parseIntegrations(data, 'mainnet')).toEqual({
			projects: { example: { displayName: 'Example Protocol' } },
			contracts: { [pool]: { label: 'Pool', project: 'example' } },
		})
	})
})

describe('lookups', () => {
	const integrations = parseIntegrations(
		registry({
			[pool]: { label: 'Example Pool' },
			[oracle]: { label: 'Example Oracle' },
		}),
		'mainnet',
	)

	it('finds projects before contracts and resolves project pages', () => {
		expect(searchProjects('example', integrations)).toEqual([
			{ type: 'project', name: 'example', displayName: 'Example Protocol' },
		])
		expect(searchProjects('protocol', integrations)).toHaveLength(1)
		expect(searchKnownContracts('example pool', integrations)[0].label).toBe(
			'Example Pool',
		)
		expect(
			getProject(integrations, 'example')?.contracts.map(
				([address]) => address,
			),
		).toEqual([oracle, pool])
		for (const name of ['missing', 'constructor'])
			expect(getProject(integrations, name)).toBeUndefined()
	})
})

describe('shortLabel', () => {
	it('drops a leading project name only', () => {
		expect(shortLabel('Aave V4 Core Hub', 'Aave V4')).toBe('Core Hub')
		expect(shortLabel('Core Hub', 'Aave V4')).toBe('Core Hub')
		expect(shortLabel('Aave V4', 'Aave V4')).toBe('Aave V4')
		expect(shortLabel('Aave V4 Core Hub')).toBe('Aave V4 Core Hub')
	})
})

describe('getIntegrations', () => {
	it('fails soft, caches and serves only the explorer network', async () => {
		vi.useFakeTimers()
		vi.spyOn(console, 'error').mockImplementation(() => {})
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 503 }))
			.mockResolvedValueOnce(
				Response.json(registry({ [pool]: { label: 'Pool' } })),
			)
		vi.stubGlobal('fetch', fetch)
		expect(await getIntegrations()).toEqual({ projects: {}, contracts: {} })
		vi.advanceTimersByTime(30_001)
		expect(Object.keys((await getIntegrations()).contracts)).toEqual([pool])
		vi.mocked(getTempoEnv).mockReturnValue('testnet')
		expect(Object.keys((await getIntegrations()).contracts)).toEqual([oracle])
		vi.mocked(getTempoEnv).mockReturnValue('devnet')
		expect(await getIntegrations()).toEqual({ projects: {}, contracts: {} })
		expect(fetch).toHaveBeenCalledTimes(2)
	})
})
