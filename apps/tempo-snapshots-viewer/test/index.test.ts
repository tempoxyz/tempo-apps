import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'

const R2_PUBLIC_URL = 'https://r2.example'
const ORIGIN = 'https://snapshots.tempo.xyz'
const INJECTED_OPTION = 'v1</option><option value="ghost" selected>Injected'

// In-memory stand-in for the R2 bucket binding: just enough of get, head,
// put and list for the viewer.
class FakeBucket {
	objects = new Map<string, string>()

	set(key: string, value: unknown): void {
		this.objects.set(
			key,
			typeof value === 'string' ? value : JSON.stringify(value),
		)
	}

	async get(key: string) {
		const value = this.objects.get(key)
		if (value === undefined) return null
		return {
			key,
			size: value.length,
			json: async () => JSON.parse(value),
			text: async () => value,
		}
	}

	async head(key: string) {
		const value = this.objects.get(key)
		return value === undefined ? null : { key, size: value.length }
	}

	async put(key: string, value: string) {
		this.objects.set(key, value)
	}

	async list(options: { prefix?: string; delimiter?: string } = {}) {
		const prefix = options.prefix ?? ''
		const prefixes = new Set<string>()
		const objects: { key: string; size: number }[] = []
		for (const [key, value] of this.objects) {
			if (!key.startsWith(prefix)) continue
			const rest = key.slice(prefix.length)
			const cut = options.delimiter ? rest.indexOf(options.delimiter) : -1
			if (cut >= 0) prefixes.add(prefix + rest.slice(0, cut + 1))
			else objects.push({ key, size: value.length })
		}
		return {
			objects,
			delimitedPrefixes: [...prefixes],
			truncated: false,
		}
	}
}

function addModularSnapshot(
	bucket: FakeBucket,
	dir: string,
	manifest: Record<string, unknown>,
): void {
	bucket.set(`${dir}/manifest.json`, {
		storage_version: 2,
		components: { state: { file: 'state.tar.zst', size: 1_000_000_000 } },
		...manifest,
	})
	bucket.set(`${dir}/state.tar.zst`, 'archive')
}

function indexEntry(overrides: Record<string, unknown>) {
	const manifestUrl = `${R2_PUBLIC_URL}/tempo-4217-100-1700000000/manifest.json`
	return {
		snapshotId: manifestUrl,
		chainId: '4217',
		networkKey: 'mainnet',
		networkName: 'Mainnet',
		block: 100,
		timestamp: '1700000000',
		date: '2023-11-14',
		image: 'v1.0.0',
		archiveUrl: manifestUrl,
		archiveFile: 'tempo-4217-100-1700000000/manifest.json',
		metadataUrl: manifestUrl,
		size: 1,
		isModular: true,
		components: [],
		manifestUrl,
		manifestKey: 'tempo-4217-100-1700000000/manifest.json',
		presetSizes: {
			minimal: { state: 1 },
			full: { state: 1 },
			archive: { state: 1 },
		},
		...overrides,
	}
}

function setIndex(bucket: FakeBucket, snapshots: unknown[]): void {
	bucket.set('_index.json', {
		version: 2,
		generatedAt: '2026-11-24T00:00:00.000Z',
		snapshots,
	})
}

async function request(bucket: FakeBucket, path: string): Promise<Response> {
	return worker.fetch(new Request(`${ORIGIN}${path}`), {
		SNAPSHOTS: bucket,
		R2_PUBLIC_URL,
	} as never)
}

// Renders the landing page and runs its inline script in a DOM.
async function renderPage(bucket: FakeBucket) {
	const html = await (await request(bucket, '/')).text()
	const window = new Window({
		url: `${ORIGIN}/`,
		settings: {
			enableJavaScriptEvaluation: true,
			disableJavaScriptFileLoading: true,
			disableCSSFileLoading: true,
		},
	})
	const errors: unknown[] = []
	window.addEventListener('error', (event) =>
		errors.push((event as unknown as { error: unknown }).error),
	)
	window.document.write(html)
	await window.happyDOM.waitUntilComplete()
	const document = window.document
	const options = (id: string) =>
		[...document.querySelectorAll(`#${id} option`)].map((option) => ({
			value: option.getAttribute('value'),
			text: option.textContent,
		}))
	return {
		html,
		errors,
		footer: document.querySelector('.footer')?.innerHTML ?? '',
		networkOptions: options('networkSelect'),
		snapshotOptions: options('snapshotSelect'),
		close: () => window.happyDOM.close(),
	}
}

beforeEach(() => {
	vi.spyOn(globalThis, 'fetch').mockResolvedValue(
		new Response(null, { status: 404 }),
	)
	vi.stubGlobal('caches', {
		default: { match: async () => undefined, put: async () => {} },
	})
	vi.spyOn(console, 'warn').mockImplementation(() => {})
	vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('footer block number', () => {
	it('drops an index entry whose block is not a number', async () => {
		const bucket = new FakeBucket()
		setIndex(bucket, [indexEntry({ block: '<img src=x onerror=alert(1)>' })])

		const html = await (await request(bucket, '/')).text()

		expect(html).not.toContain('<img src=x')
		expect(html).toContain('Latest snapshot: block — · —')
	})

	it('skips a manifest whose block is not a number', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-4217-100-1700000000', {
			chain_id: 4217,
			block: '<script>alert(1)</script>',
			timestamp: 1700000000,
		})

		const html = await (await request(bucket, '/')).text()
		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(html).not.toContain('<script>alert(1)</script>')
		expect(api).toEqual([])
	})

	it('renders a valid block number', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-4217-1234567-1700000000', {
			chain_id: 4217,
			block: 1234567,
			timestamp: 1700000000,
		})

		const html = await (await request(bucket, '/')).text()

		expect(html).toContain('Latest snapshot: block 1,234,567 ·')
	})
})

describe('snapshot selector', () => {
	it('shows manifest version text as text, not markup', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-4217-100-1700000000', {
			chain_id: 4217,
			block: 100,
			timestamp: 1700000000,
			tempo_version: INJECTED_OPTION,
		})

		const page = await renderPage(bucket)
		page.close()

		expect(page.errors).toEqual([])
		expect(page.snapshotOptions).toHaveLength(1)
		expect(page.snapshotOptions[0]?.text).toContain(INJECTED_OPTION)
		expect(page.snapshotOptions.map((o) => o.value)).not.toContain('ghost')
	})

	it('keeps index snapshot ids, dates and images as text', async () => {
		const bucket = new FakeBucket()
		setIndex(bucket, [
			indexEntry({
				snapshotId: 'x"><option value="ghost">Ghost</option><option value="',
				date: '<b>2023</b>',
				image: INJECTED_OPTION,
			}),
		])

		const page = await renderPage(bucket)
		page.close()

		expect(page.errors).toEqual([])
		expect(page.snapshotOptions).toEqual([
			{
				value: 'x"><option value="ghost">Ghost</option><option value="',
				text: `Latest · <b>2023</b> · ${INJECTED_OPTION}`,
			},
		])
	})
})

describe('network selector', () => {
	it('drops index entries whose chain id is not a decimal string', async () => {
		const bucket = new FakeBucket()
		setIndex(bucket, [
			indexEntry({}),
			indexEntry({
				chainId: '1"><option value="evil">Evil</option><option value="2',
				snapshotId: 'other',
			}),
		])

		const page = await renderPage(bucket)
		page.close()

		expect(page.errors).toEqual([])
		expect(page.networkOptions).toEqual([{ value: '4217', text: 'Mainnet' }])
	})

	it('skips a manifest whose chain id differs from its directory name', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-4217-100-1700000000', {
			chain_id: 4217,
			block: 100,
			timestamp: 1700000000,
		})
		addModularSnapshot(bucket, 'tempo-5-100-1700000001', {
			chain_id: '5"><option value="evil">Evil</option><option value="5',
			block: 100,
			timestamp: 1700000001,
		})

		const page = await renderPage(bucket)
		page.close()

		expect(page.errors).toEqual([])
		expect(page.networkOptions).toEqual([{ value: '4217', text: 'Mainnet' }])
	})

	it('skips legacy metadata whose chain id is not a decimal string', async () => {
		const bucket = new FakeBucket()
		bucket.set('tempo-7-100-1700000000.json', {
			chain_id: '7"><option value="evil">Evil</option><option value="7',
			block: 100,
			timestamp: '1700000000',
			archive: 'tempo-7-100-1700000000.tar.lz4',
		})
		bucket.set('tempo-7-100-1700000000.tar.lz4', 'archive')
		bucket.set('tempo-8-100-1700000000.json', {
			chain_id: '8',
			block: 100,
			timestamp: '1700000000',
			archive: 'tempo-8-100-1700000000.tar.lz4',
		})
		bucket.set('tempo-8-100-1700000000.tar.lz4', 'archive')

		const page = await renderPage(bucket)
		page.close()

		expect(page.errors).toEqual([])
		expect(page.networkOptions).toEqual([
			{ value: '8', text: 'Chain 8 · legacy only' },
		])
	})
})

describe('published data', () => {
	it('keeps legacy snapshots whose block is a decimal string', async () => {
		const bucket = new FakeBucket()
		bucket.set('tempo-4217-50639520-1795550571.json', {
			chain_id: '4217',
			block: '50639520',
			timestamp: '1795550571',
			image: 'ghcr.io/tempoxyz/tempo:sha-a9d6748',
			archive: 'tempo-4217-50639520-1795550571.tar.lz4',
		})
		bucket.set('tempo-4217-50639520-1795550571.tar.lz4', 'archive')

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toMatchObject([
			{ chainId: '4217', block: '50639520', isModular: false },
		])
	})

	it('accepts the index entries production serves today', async () => {
		const bucket = new FakeBucket()
		setIndex(bucket, [
			indexEntry({}),
			indexEntry({
				snapshotId: 'legacy',
				block: '50639520',
				isModular: false,
				presetSizes: undefined,
			}),
		])

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toHaveLength(2)
	})

	it('skips a manifest whose timestamp is not a whole number', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-4217-100-1700000000', {
			chain_id: 4217,
			block: 100,
			timestamp: 1700000000.5,
		})

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toEqual([])
	})

	it('keeps index entries whose legacy timestamp is a number', async () => {
		const bucket = new FakeBucket()
		setIndex(bucket, [
			indexEntry({}),
			indexEntry({
				snapshotId: 'legacy',
				block: '50639520',
				timestamp: 1700000001,
				isModular: false,
				presetSizes: undefined,
			}),
		])

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toHaveLength(2)
		expect(api[0]).toMatchObject({
			snapshotId: 'legacy',
			timestamp: '1700000001',
		})
	})

	it('lists a manifest whose component is a per-file archive set', async () => {
		const bucket = new FakeBucket()
		const sst = (id: string) => `shared/42431/rocksdb_indices/${id}.tar.zst`
		addModularSnapshot(bucket, 'tempo-42431-200-1700000000', {
			chain_id: 42431,
			block: 200,
			timestamp: 1700000000,
			components: {
				state: { file: 'state.tar.zst', size: 1_000_000_000 },
				rocksdb_indices: {
					archives: [
						{ file: sst('000001-a'), size: 2_000_000_000 },
						{ file: sst('000002-b'), size: 3_000_000_000 },
					],
				},
			},
		})
		bucket.set(sst('000001-a'), 'archive')
		bucket.set(sst('000002-b'), 'archive')

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toMatchObject([
			{
				chainId: '42431',
				block: 200,
				size: 6_000_000_000,
				components: expect.arrayContaining([
					expect.objectContaining({
						name: 'rocksdb_indices',
						size: 5_000_000_000,
					}),
				]),
			},
		])
	})

	it('skips a per-file manifest whose last archive is missing', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-42431-200-1700000000', {
			chain_id: 42431,
			block: 200,
			timestamp: 1700000000,
			components: {
				state: { file: 'state.tar.zst', size: 1 },
				rocksdb_indices: {
					archives: [
						{ file: 'shared/42431/rocksdb_indices/x.tar.zst', size: 1 },
					],
				},
			},
		})

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toEqual([])
	})

	it('rescans the bucket when no index entry is valid', async () => {
		const bucket = new FakeBucket()
		setIndex(bucket, [null, null])
		bucket.set('tempo-4217-100-1700000000.json', {
			chain_id: '4217',
			block: '100',
			timestamp: '1700000000',
			archive: 'tempo-4217-100-1700000000.tar.lz4',
		})
		bucket.set('tempo-4217-100-1700000000.tar.lz4', 'archive')

		const api = await (await request(bucket, '/api/snapshots')).json()
		const index = JSON.parse(bucket.objects.get('_index.json') ?? '{}')

		expect(api).toMatchObject([{ chainId: '4217', block: '100' }])
		expect(index.snapshots).toHaveLength(1)
	})
})

describe('CDN-backed networks', () => {
	const CDN_PUBLIC_URL = 'https://snapshots-cdn.tempo.xyz'

	function mockCdnFetch(files: Record<string, string>) {
		return vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async (input, init) => {
				const url = new URL(
					typeof input === 'string'
						? input
						: input instanceof URL
							? input.toString()
							: input.url,
				)
				if (url.origin !== CDN_PUBLIC_URL) {
					return new Response('Not Found', { status: 404 })
				}
				const key = url.pathname.replace(/^\//, '')
				const body = files[key]
				if (body === undefined) {
					return new Response('Access Denied', { status: 403 })
				}
				if (init?.method === 'HEAD') {
					return new Response(null, { status: 200 })
				}
				return new Response(body, {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				})
			})
	}

	it('lists Moderato snapshots from CDN, prefers CDN over R2, and proxies /:chainId/manifest.json', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-4217-100-1700000000', {
			chain_id: 4217,
			block: 100,
			timestamp: 1700000000,
		})
		addModularSnapshot(bucket, 'tempo-42431-50-1699999999', {
			chain_id: 42431,
			block: 50,
			timestamp: 1699999999,
		})

		const cdnDir = 'moderato/tempo-42431-51468999-1798606804'
		const cdnManifest = {
			base_url: `${CDN_PUBLIC_URL}/`,
			chain_id: 42431,
			block: 51469003,
			timestamp: 1798606804,
			storage_version: 2,
			reth_version: '1.19.4-dev',
			components: {
				state: { file: `${cdnDir}/state.tar.zst`, size: 50_000_000_000 },
				rocksdb_indices: {
					archives: [
						{
							file: 'moderato/shared/42431/rocksdb_indices/000001.tar.zst',
							size: 1_000_000_000,
						},
					],
				},
			},
		}
		mockCdnFetch({
			'moderato/index.json': JSON.stringify({
				version: 1,
				snapshots: [cdnDir],
			}),
			[`${cdnDir}/manifest.json`]: JSON.stringify(cdnManifest),
			[`${cdnDir}/state.tar.zst`]: 'archive',
			'moderato/shared/42431/rocksdb_indices/000001.tar.zst': 'archive',
		})

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toEqual([
			expect.objectContaining({
				chainId: '42431',
				block: 51469003,
				manifestUrl: `${CDN_PUBLIC_URL}/${cdnDir}/manifest.json`,
				manifestKey: `${cdnDir}/manifest.json`,
				size: 51_000_000_000,
			}),
			expect.objectContaining({
				chainId: '4217',
				block: 100,
				manifestUrl: `${R2_PUBLIC_URL}/tempo-4217-100-1700000000/manifest.json`,
			}),
		])

		const manifestRes = await request(bucket, '/42431/manifest.json')
		expect(manifestRes.status).toBe(200)
		expect(await manifestRes.json()).toEqual(cdnManifest)
	})

	it('serves paginated CDN history for Moderato', async () => {
		const bucket = new FakeBucket()
		const dir1 = 'moderato/tempo-42431-200-1700000200'
		const dir2 = 'moderato/tempo-42431-100-1700000100'
		mockCdnFetch({
			'moderato/index.json': JSON.stringify({
				version: 1,
				snapshots: [dir1, dir2],
			}),
			[`${dir1}/manifest.json`]: JSON.stringify({
				chain_id: 42431,
				block: 200,
				timestamp: 1700000200,
				storage_version: 2,
				components: { state: { file: `${dir1}/state.tar.zst`, size: 10 } },
			}),
			[`${dir1}/state.tar.zst`]: 'archive',
			[`${dir2}/manifest.json`]: JSON.stringify({
				chain_id: 42431,
				block: 100,
				timestamp: 1700000100,
				storage_version: 2,
				components: { state: { file: `${dir2}/state.tar.zst`, size: 10 } },
			}),
			[`${dir2}/state.tar.zst`]: 'archive',
		})

		const res = await request(
			bucket,
			'/api/snapshots/history?chainId=42431&beforeBlock=250&limit=1',
		)
		const body = (await res.json()) as {
			snapshots: { block: number; manifestUrl: string }[]
			hasMore: boolean
		}

		expect(body.hasMore).toBe(true)
		expect(body.snapshots).toEqual([
			expect.objectContaining({
				block: 200,
				manifestUrl: `${CDN_PUBLIC_URL}/${dir1}/manifest.json`,
			}),
		])
	})

	it('skips incomplete CDN snapshots missing terminal archives and falls back to R2', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-42431-50-1699999999', {
			chain_id: 42431,
			block: 50,
			timestamp: 1699999999,
		})
		const cdnDir = 'moderato/tempo-42431-200-1700000200'
		mockCdnFetch({
			'moderato/index.json': JSON.stringify({
				version: 1,
				snapshots: [cdnDir],
			}),
			[`${cdnDir}/manifest.json`]: JSON.stringify({
				chain_id: 42431,
				block: 200,
				timestamp: 1700000200,
				storage_version: 2,
				components: { state: { file: `${cdnDir}/state.tar.zst`, size: 10 } },
			}),
			// state.tar.zst omitted so HEAD fails completeness check
		})

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toMatchObject([
			{
				chainId: '42431',
				block: 50,
				manifestUrl: `${R2_PUBLIC_URL}/tempo-42431-50-1699999999/manifest.json`,
			},
		])
	})

	it('falls back to R2 history when CDN has no older or loadable snapshots', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-42431-50-1699999999', {
			chain_id: 42431,
			block: 50,
			timestamp: 1699999999,
		})
		const cdnDir = 'moderato/tempo-42431-200-1700000200'
		mockCdnFetch({
			'moderato/index.json': JSON.stringify({
				version: 1,
				snapshots: [cdnDir],
			}),
			[`${cdnDir}/manifest.json`]: JSON.stringify({
				chain_id: 42431,
				block: 200,
				timestamp: 1700000200,
				storage_version: 2,
				components: { state: { file: `${cdnDir}/state.tar.zst`, size: 10 } },
			}),
		})

		const olderRes = await request(
			bucket,
			'/api/snapshots/history?chainId=42431&beforeBlock=100&limit=5',
		)
		const olderBody = (await olderRes.json()) as {
			snapshots: { block: number; manifestUrl: string }[]
			hasMore: boolean
		}
		expect(olderBody.snapshots).toEqual([
			expect.objectContaining({
				block: 50,
				manifestUrl: `${R2_PUBLIC_URL}/tempo-42431-50-1699999999/manifest.json`,
			}),
		])

		const brokenRes = await request(
			bucket,
			'/api/snapshots/history?chainId=42431&beforeBlock=250&limit=5',
		)
		const brokenBody = (await brokenRes.json()) as {
			snapshots: { block: number; manifestUrl: string }[]
			hasMore: boolean
		}
		expect(brokenBody.snapshots).toEqual([
			expect.objectContaining({
				block: 50,
				manifestUrl: `${R2_PUBLIC_URL}/tempo-42431-50-1699999999/manifest.json`,
			}),
		])
	})

	it('sets hasMore on the last CDN history page when older R2 snapshots remain and skips broken CDN windows without skipping valid CDN entries', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-42431-50-1699999999', {
			chain_id: 42431,
			block: 50,
			timestamp: 1699999999,
		})
		const brokenDir = 'moderato/tempo-42431-300-1700000300'
		const validDir = 'moderato/tempo-42431-200-1700000200'
		mockCdnFetch({
			'moderato/index.json': JSON.stringify({
				version: 1,
				snapshots: [brokenDir, validDir],
			}),
			[`${brokenDir}/manifest.json`]: JSON.stringify({
				chain_id: 42431,
				block: 300,
				timestamp: 1700000300,
				storage_version: 2,
				components: { state: { file: `${brokenDir}/state.tar.zst`, size: 10 } },
			}),
			[`${validDir}/manifest.json`]: JSON.stringify({
				chain_id: 42431,
				block: 200,
				timestamp: 1700000200,
				storage_version: 2,
				components: { state: { file: `${validDir}/state.tar.zst`, size: 10 } },
			}),
			[`${validDir}/state.tar.zst`]: 'archive',
		})

		// Window of limit=1 skips broken block 300, returns valid CDN block 200, and keeps hasMore=true for R2 block 50
		const page1 = (await (
			await request(
				bucket,
				'/api/snapshots/history?chainId=42431&beforeBlock=350&limit=1',
			)
		).json()) as {
			snapshots: { block: number; manifestUrl: string }[]
			hasMore: boolean
		}
		expect(page1.hasMore).toBe(true)
		expect(page1.snapshots).toEqual([
			expect.objectContaining({
				block: 200,
				manifestUrl: `${CDN_PUBLIC_URL}/${validDir}/manifest.json`,
			}),
		])

		// Next page seamlessly reaches older R2 block 50 with hasMore=false
		const page2 = (await (
			await request(
				bucket,
				'/api/snapshots/history?chainId=42431&beforeBlock=200&limit=1',
			)
		).json()) as {
			snapshots: { block: number; manifestUrl: string }[]
			hasMore: boolean
		}
		expect(page2.hasMore).toBe(false)
		expect(page2.snapshots).toEqual([
			expect.objectContaining({
				block: 50,
				manifestUrl: `${R2_PUBLIC_URL}/tempo-42431-50-1699999999/manifest.json`,
			}),
		])
	})

	it('falls back to R2 when CDN listing fails', async () => {
		const bucket = new FakeBucket()
		addModularSnapshot(bucket, 'tempo-42431-50-1699999999', {
			chain_id: 42431,
			block: 50,
			timestamp: 1699999999,
		})
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response('Access Denied', { status: 403 }),
		)

		const api = await (await request(bucket, '/api/snapshots')).json()

		expect(api).toMatchObject([
			{
				chainId: '42431',
				block: 50,
				manifestUrl: `${R2_PUBLIC_URL}/tempo-42431-50-1699999999/manifest.json`,
			},
		])
	})
})
