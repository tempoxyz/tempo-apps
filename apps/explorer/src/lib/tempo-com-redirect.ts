import { normalizeSearchInput } from '#lib/tempo-address'

/**
 * The mainnet explorer moved to tempo.com/explorer. Every page of
 * explore.tempo.xyz and its aliases permanently redirects to its matching
 * page there, with its query. `/api/*` keeps answering, since other apps and
 * scripts call it.
 */

const origin = 'https://tempo.com'

const retiredHosts = new Set([
	'explore.4217.tempo.xyz',
	'explore.mainnet.tempo.xyz',
	'explore.presto.tempo.xyz',
	'explore.tempo.xyz',
])

const address = /^0x[\da-fA-F]{40}$/
const hash = /^0x[\da-fA-F]{64}$/

// Old address tabs that tempo.com names differently. `null` drops the tab, so
// the page opens on its first one.
const addressTabs: Record<string, string | null> = {
	assets: 'holdings',
	contract: 'source',
	earn: null,
	history: 'activity',
	token: null,
	transactions: 'activity',
	vault: null,
}

// Old token tabs, as the old explorer's /token/$address resolved them.
const tokenTabs: Record<string, string | null> = {
	contract: 'source',
	holders: 'holders',
	interact: 'interact',
	token: null,
}

// Old list pages whose path is the same under /explorer.
const samePaths = new Set([
	'/blocks',
	'/fee-amm',
	'/markets',
	'/payments',
	'/simulate',
	'/vaults',
])

/**
 * Returns the tempo.com location of a request to a retired explorer host, or
 * `undefined` for another host or an `/api/*` path.
 */
export function getTempoComLocation(
	requestUrl: string | URL,
): string | undefined {
	const url = new URL(requestUrl)
	if (!retiredHosts.has(url.hostname.toLowerCase())) return undefined
	if (url.pathname === '/api' || url.pathname.startsWith('/api/'))
		return undefined

	const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : '/'
	const search = new URLSearchParams(url.search)

	const target =
		path === '/search' || (path === '/' && search.has('q'))
			? getSearchTarget((search.get('q') ?? '').trim())
			: getTarget(path, search)
	return target.startsWith('https://') ? target : `${origin}${target}`
}

function withSearch(path: string, search: URLSearchParams): string {
	const query = search.toString()
	return query ? `${path}?${query}` : path
}

function renameTab(
	search: URLSearchParams,
	tabs: Record<string, string | null>,
	fallback?: string,
): URLSearchParams {
	const result = new URLSearchParams(search)
	const tab = result.get('tab')
	if (tab === null) return result
	const renamed = Object.hasOwn(tabs, tab) ? tabs[tab] : (fallback ?? tab)
	if (renamed) result.set('tab', renamed)
	else result.delete('tab')
	return result
}

// The page that a block number, an address, or a hash names, as the old
// explorer's search resolved them. tempo.com has no page of search results,
// so another query lands on the explorer's home.
function getSearchTarget(query: string): string {
	const block = query.replace(/^#\s*/, '')
	if (/^\d+$/.test(block) && Number.isSafeInteger(Number(block)))
		return `/explorer/block/${Number(block)}/`
	const account = toAddress(query)
	if (account) return `/explorer/address/${account}/`
	if (hash.test(query)) return `/explorer/tx/${query}/`
	return '/explorer/'
}

// The hexadecimal address of a hexadecimal or Tempo-formatted address.
function toAddress(value: string): string | undefined {
	if (address.test(value)) return value
	const normalized = normalizeSearchInput(value)
	return address.test(normalized) ? normalized : undefined
}

function getTarget(path: string, search: URLSearchParams): string {
	const segments = path.split('/').slice(1)
	const [first = '', second, third] = segments
	const page = (target: string) =>
		withSearch(target.endsWith('/') ? target : `${target}/`, search)

	if (path === '/') return page('/explorer/')
	if (path === '/llms.txt' || path === '/llms-full.txt')
		return `${origin}/explorer.md`
	if (samePaths.has(path)) return page(`/explorer${path}`)

	if (segments.length === 1) {
		if (address.test(first))
			return withSearch(
				`/explorer/address/${first}/`,
				renameTab(search, addressTabs),
			)
		if (hash.test(first)) return page(`/explorer/tx/${first}`)
		if (/^\d+$/.test(first)) return page(`/explorer/block/${first}`)
		if (first === 'tokens') return page('/explorer/stablecoins')
		if (first === 'dex' || first === 'propamm') {
			const markets = new URLSearchParams(search)
			markets.set('venue', first)
			return withSearch('/explorer/markets/', markets)
		}
		if (first === 'earn') {
			const vaults = new URLSearchParams(search)
			vaults.set('kind', 'earn')
			return withSearch('/explorer/vaults/', vaults)
		}
	}

	if (segments.length === 2 && second) {
		const account = first === 'address' ? toAddress(second) : undefined
		if (account)
			return withSearch(
				`/explorer/address/${account}/`,
				renameTab(search, addressTabs),
			)
		if (first === 'token' || first === 'tokens') {
			if (!address.test(second)) return page(`/explorer/token/${second}`)
			const tabs =
				search.has('tab') || search.has('a')
					? renameTab(search, tokenTabs, 'transfers')
					: search
			return withSearch(`/explorer/address/${second}/`, tabs)
		}
		if ((first === 'tx' || first === 'transaction') && hash.test(second))
			return page(`/explorer/tx/${second}`)
		if (first === 'receipt') {
			const match = second.match(/^(0x[\da-fA-F]{64})(\.json|\.pdf|\.txt)?$/)
			if (match?.[2]) return withSearch(`/explorer/receipt/${second}`, search)
			if (match) return page(`/explorer/receipt/${second}`)
		}
		if (
			(first === 'block' || first === 'blocks') &&
			(/^(\d+|latest)$/.test(second) || hash.test(second))
		)
			return page(`/explorer/block/${second}`)
		if ((first === 'earn' || first === 'vaults') && address.test(second))
			return page(`/explorer/vaults/${second}`)
		if (first === 'policy' && /^\d+$/.test(second))
			return page(`/explorer/policy/${second}`)
	}

	if (segments.length === 3 && second && third) {
		if (first === 'block' && second === 'countdown' && /^\d+$/.test(third))
			return page(`/explorer/block/countdown/${third}`)
		if (first === 'dex' && address.test(second) && address.test(third))
			return page(`/explorer/dex/${second}/${third}`)
	}

	return '/explorer/'
}
