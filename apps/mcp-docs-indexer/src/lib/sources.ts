export type Source = {
	id: string
	instanceId?: string
	base: string
	indexPath?: string
	description?: string
}

type SourceConfig = {
	id?: unknown
	instanceId?: unknown
	base?: unknown
	indexPath?: unknown
	description?: unknown
}

/**
 * Parse deploy-time source configuration from `wrangler.jsonc`.
 *
 * Adding a docs source should not require changing Worker code unless the new
 * site exposes a different index or Markdown URL format.
 */
export function parseSources(config: unknown): Source[] {
	const sources = typeof config === 'string' ? JSON.parse(config) : config
	if (!Array.isArray(sources)) throw new Error('SOURCES must be an array')
	return sources.map((source, index) => normalizeSource(source, index))
}

function normalizeSource(source: SourceConfig, index: number): Source {
	if (!source || typeof source !== 'object') {
		throw new Error(`SOURCES[${index}] must be an object`)
	}

	const id = expectString(source.id, `SOURCES[${index}].id`)
	const base = normalizeBase(
		expectString(source.base, `SOURCES[${index}].base`),
		index,
	)
	const indexPath =
		typeof source.indexPath === 'string' ? source.indexPath.trim() : '/llms.txt'
	const description =
		typeof source.description === 'string'
			? source.description.trim()
			: undefined

	return {
		id,
		...(source.instanceId === undefined
			? {}
			: {
					instanceId: expectString(
						source.instanceId,
						`SOURCES[${index}].instanceId`,
					),
				}),
		base,
		indexPath: indexPath.startsWith('/') ? indexPath : `/${indexPath}`,
		...(description ? { description } : {}),
	}
}

function normalizeBase(value: string, index: number): string {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error(`SOURCES[${index}].base must be a valid URL`)
	}
	if (url.protocol !== 'https:') {
		throw new Error(`SOURCES[${index}].base must be an https URL`)
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

export function sourceIndexUrl(source: Source): string {
	return new URL(
		`.${source.indexPath ?? '/llms.txt'}`,
		`${source.base}/`,
	).toString()
}

// Tempo's docs moved from tempo.xyz to tempo.com; links on either origin (and
// on the legacy docs.tempo.xyz host) belong to the same `/developers` source.
const tempoDocsOrigins = new Set([
	'https://tempo.com',
	'https://www.tempo.com',
	'https://tempo.xyz',
	'https://www.tempo.xyz',
])

// Bound work before parsing a URL or allocating one entry per path segment.
export const MAX_DOC_URL_CHARS = 8192

// Validate before URL normalization removes dot segments. Reject encoded
// separators and nested escapes so a downstream decoder cannot change the path.
export function isSafePagePath(path: string): boolean {
	try {
		return path.split('/').every((segment) => {
			const decoded = decodeURIComponent(segment)
			return (
				decoded.trim() !== '.' &&
				decoded.trim() !== '..' &&
				!/[\\/%?#\p{Cc}]/u.test(decoded)
			)
		})
	} catch {
		return false
	}
}

export function resolveSourcePageUrl(
	raw: string,
	base: string,
): URL | undefined {
	if (raw.length > MAX_DOC_URL_CHARS) return undefined
	try {
		const root = new URL(base)
		const prefix = root.pathname.replace(/\/+$/, '')
		let url = new URL(raw, `${base.replace(/\/+$/, '')}/`)
		const tempoDocs =
			tempoDocsOrigins.has(root.origin) && prefix === '/developers'
		if (tempoDocs && url.origin === 'https://docs.tempo.xyz') {
			url = new URL(`${prefix}${url.pathname}`, root.origin)
		} else if (
			tempoDocs &&
			url.origin !== root.origin &&
			tempoDocsOrigins.has(url.origin)
		) {
			url = new URL(url.pathname, root.origin)
		} else if (
			raw.startsWith('/') &&
			!raw.startsWith('//') &&
			prefix &&
			url.pathname !== prefix &&
			!url.pathname.startsWith(`${prefix}/`)
		) {
			url.pathname = `${prefix}${url.pathname}`
		}
		if (
			url.origin !== root.origin ||
			(prefix &&
				url.pathname !== prefix &&
				!url.pathname.startsWith(`${prefix}/`))
		)
			return undefined
		if (!isSafePagePath(url.pathname)) return undefined
		url.hash = ''
		url.search = ''
		return url
	} catch {
		return undefined
	}
}

function expectString(value: unknown, name: string): string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Error(`${name} must be a non-empty string`)
	}
	return value.trim()
}
