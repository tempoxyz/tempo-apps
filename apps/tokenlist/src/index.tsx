import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { Docs } from '#docs.tsx'

import { CHAIN_IDS } from '#chains.ts'
import { OpenAPISpec, TokenList } from '#schema.ts'

const app = new Hono<{ Bindings: Cloudflare.Env }>()

app.use('*', cors())

const staticAssetBindingError =
	'Static assets binding "ASSETS" is not configured.'

/** Base URL for the Tempo API. */
const tempoApiUrl = 'https://api.tempo.xyz'

type TokenInfo = {
	chainId: number
	address: string
	decimals: number
	name: string
	symbol: string
	logoURI?: string
}

type TokenListInfo = {
	name: string
	timestamp: string
	version: {
		major: number
		minor: number
		patch: number
	}
	tokens: TokenInfo[]
}

/**
 * How long a chain's tokenlist is served from cache, in seconds. The list
 * changes only when the verified-token set does, and the Tempo API already
 * allows anonymous callers a five-minute freshness window.
 */
const tokenListMaxAge = 60

/** `Cache-Control` for a tokenlist response that expires in `maxAge` seconds. */
function tokenListCacheControl(maxAge: number): string {
	return `public, max-age=${maxAge}`
}

/** Header on cache entries holding when the list was read, in epoch ms. */
const fetchedAtHeader = 'X-Tokenlist-Fetched-At'

/** A chain's tokenlist and how many more seconds it may be served. */
type CachedTokenList = {
	tokenlist: TokenListInfo
	maxAge: number
}

/**
 * The cache key for a chain's tokenlist: a URL on this Worker's own host, so
 * the entry lives in its zone, and without the API key.
 */
function tokenListCacheKey(origin: string, chainId: number): Request {
	return new Request(new URL(`/__cache/tokenlist/${chainId}`, origin))
}

/** The Workers default cache, or `undefined` outside the Workers runtime. */
function defaultCache(): Cache | undefined {
	if (typeof caches === 'undefined') return undefined
	return (caches as unknown as { default?: Cache }).default
}

/**
 * Reads a chain's tokenlist from the cache. A cache error is treated as a
 * miss so the request falls through to the Tempo API.
 */
async function readCachedTokenList(
	cache: Cache,
	cacheKey: Request,
): Promise<CachedTokenList | null> {
	try {
		const cached = await cache.match(cacheKey)
		if (!cached) return null

		const fetchedAt = Number(cached.headers.get(fetchedAtHeader))
		const age = Number.isFinite(fetchedAt)
			? Math.max(0, Math.floor((Date.now() - fetchedAt) / 1000))
			: 0
		return {
			tokenlist: (await cached.json()) as TokenListInfo,
			maxAge: Math.max(0, tokenListMaxAge - age),
		}
	} catch (error) {
		console.warn('tokenlist cache read failed', error)
		return null
	}
}

/**
 * Fetches the chain's tokenlist from the Tempo API, through the Cache API
 * for {@link tokenListMaxAge} seconds. Returns `null` when the chain is
 * unsupported or the request fails (callers map this to 404); failures are
 * not cached, so a rate-limited or failed read is retried on the next request.
 */
async function fetchTokenList(
	env: Cloudflare.Env,
	chainId: number,
	origin: string,
): Promise<CachedTokenList | null> {
	const cache = defaultCache()
	const cacheKey = tokenListCacheKey(origin, chainId)
	if (cache) {
		const cached = await readCachedTokenList(cache, cacheKey)
		if (cached) return cached
	}

	const url = new URL('/v1/tokenlist', tempoApiUrl)
	url.searchParams.set('chainId', String(chainId))

	const response = await fetch(url, {
		headers: env.TEMPO_API_KEY
			? { 'tempo-api-key': env.TEMPO_API_KEY }
			: undefined,
	})
	if (!response.ok) return null

	const body = (await response.json()) as Partial<TokenListInfo>
	if (!Array.isArray(body.tokens)) return null

	const tokenlist = body as TokenListInfo
	try {
		await cache?.put(
			cacheKey,
			new Response(JSON.stringify(tokenlist), {
				headers: {
					'Cache-Control': tokenListCacheControl(tokenListMaxAge),
					'Content-Type': 'application/json',
					[fetchedAtHeader]: String(Date.now()),
				},
			}),
		)
	} catch (error) {
		console.warn('tokenlist cache write failed', error)
	}

	return { tokenlist, maxAge: tokenListMaxAge }
}

const tokenIconExtensions = ['svg', 'png'] as const
const tokenIconContentTypes = {
	svg: 'image/svg+xml',
	png: 'image/png',
} satisfies Record<(typeof tokenIconExtensions)[number], string>

function getTokenIconBaseName(address: string): string {
	const lowercased = address.toLowerCase()
	for (const extension of tokenIconExtensions) {
		const suffix = `.${extension}`
		if (lowercased.endsWith(suffix)) return lowercased.slice(0, -suffix.length)
	}
	return lowercased
}

/** Bundled icon names: a token address or a plain named icon (e.g. `usdc`). */
const tokenIconBaseNamePattern = /^(?:0x[0-9a-f]{40}|[a-z0-9]+)$/
const tokenAddressPattern = /^0x[0-9a-f]{40}$/

app
	.get('/', (context) => context.redirect('/docs'))
	.get('/health', (_context) => new Response('ok'))
	.get('/docs', async (context) => context.html(<Docs />))
	.get('/version', async (context) =>
		context.json({
			timestamp: Date.now(),
			source: 'https://github.com/tempoxyz/tempo-apps',
			rev: __BUILD_VERSION__,
			chains: CHAIN_IDS,
		}),
	)

app
	.get('/schema/openapi', async (context) => context.json(OpenAPISpec))
	.get('/schema/openapi.json', async (context) => context.json(OpenAPISpec))
	.get('/schema/tokenlist', async (context) => context.json(TokenList))
	.get('/schema/tokenlist.json', async (context) => context.json(TokenList))

app.get('/icon/:chain_id', async (context) => {
	const chainId = context.req.param('chain_id')
	if (!CHAIN_IDS.includes(Number(chainId))) return context.notFound()

	const assets = context.env.ASSETS
	if (!assets)
		return new Response(staticAssetBindingError, {
			status: 500,
		})

	const assetUrl = new URL(`/${chainId}/icon.svg`, 'http://assets')
	const assetResponse = await assets.fetch(assetUrl)

	if (assetResponse.status === 404) return context.notFound()

	// Let CF set correct headers; override only when missing
	const headers = new Headers(assetResponse.headers)
	if (!headers.has('Content-Type')) headers.set('Content-Type', 'image/svg+xml')

	return new Response(assetResponse.body, {
		status: assetResponse.status,
		headers,
	})
})

app.get('/icon/:chain_id/:address', async (context) => {
	const address = context.req.param('address')
	const chainId = context.req.param('chain_id')

	if (!CHAIN_IDS.includes(Number(chainId))) return context.notFound()

	const iconBaseName = getTokenIconBaseName(address)
	// Only look up names that cannot change the asset path; anything else
	// gets the fallback icon.
	const isValidBaseName = tokenIconBaseNamePattern.test(iconBaseName)
	// Contract artwork is managed by the API; keep bundled icons as a fallback.
	if (tokenAddressPattern.test(iconBaseName)) {
		const response = await fetch(
			`${tempoApiUrl}/assets/${chainId}/icons/${iconBaseName}`,
			{ signal: AbortSignal.timeout(2_000) },
		).catch(() => undefined)
		if (response?.ok) return response
	}

	const assets = context.env.ASSETS
	if (!assets) return new Response(staticAssetBindingError, { status: 500 })
	let assetResponse: Response | undefined
	let contentType = 'image/svg+xml'
	for (const extension of isValidBaseName ? tokenIconExtensions : []) {
		const assetUrl = new URL(
			`/${chainId}/icons/${iconBaseName}.${extension}`,
			'http://assets',
		)
		const response = await assets.fetch(assetUrl)
		if (response.status === 200) {
			assetResponse = response
			contentType = tokenIconContentTypes[extension]
			break
		}
	}

	if (!assetResponse)
		assetResponse = await assets.fetch(
			new URL(`/${chainId}/icons/fallback.svg`, 'http://assets'),
		)

	// Let CF set correct headers; override only when missing
	const headers = new Headers(assetResponse.headers)
	if (!headers.has('Content-Type')) headers.set('Content-Type', contentType)

	return new Response(assetResponse.body, {
		status: assetResponse.status,
		headers,
	})
})

app.get('/list/:chain_id', async (context) => {
	const chainId = Number(context.req.param('chain_id'))
	if (!CHAIN_IDS.includes(chainId)) return context.notFound()

	const result = await fetchTokenList(
		context.env,
		chainId,
		new URL(context.req.url).origin,
	)
	if (!result) return context.notFound()

	context.header('Cache-Control', tokenListCacheControl(result.maxAge))
	return context.json(result.tokenlist)
})

// id could be symbol or address
app.get('/asset/:chain_id/:id', async (context) => {
	const id = context.req.param('id')
	const chainId = Number(context.req.param('chain_id'))

	if (!CHAIN_IDS.includes(chainId)) return context.notFound()

	const result = await fetchTokenList(
		context.env,
		chainId,
		new URL(context.req.url).origin,
	)
	if (!result) return context.notFound()

	const asset = result.tokenlist.tokens.find(
		(token) =>
			token.symbol?.toLowerCase() === id.toLowerCase() ||
			token.address?.toLowerCase() === id.toLowerCase(),
	)

	if (!asset) return context.notFound()

	context.header('Cache-Control', tokenListCacheControl(result.maxAge))
	return context.json(asset)
})

app.get('/lists/all', async (context) => {
	const origin = new URL(context.req.url).origin
	const responses = await Promise.allSettled(
		CHAIN_IDS.map((chainId) => fetchTokenList(context.env, chainId, origin)),
	)

	const results = responses
		.map((response) =>
			response.status === 'fulfilled' ? response.value : null,
		)
		.filter((result): result is CachedTokenList => result !== null)

	// A partial result (a chain's read failed) is not cached downstream; a
	// complete one expires with its oldest chain.
	context.header(
		'Cache-Control',
		results.length === CHAIN_IDS.length
			? tokenListCacheControl(Math.min(...results.map((r) => r.maxAge)))
			: 'no-store',
	)
	return context.json(results.map((result) => result.tokenlist))
})

export default app satisfies ExportedHandler<Cloudflare.Env>
