import { createServerFn } from '@tanstack/react-start'
import type { Address } from 'ox'
import { getAccountTag } from '#lib/account'
import { contractRegistry } from '#lib/domain/contracts'
import { isZonePortalAddress } from '#lib/domain/zones'
import { getTempoEnv, type TempoEnv } from '#lib/env'

export type IntegrationSource = { repo: string; rev: string; path: string }
export type Integrations = {
	projects: Record<string, { displayName: string; repo?: string | undefined }>
	contracts: Record<
		string,
		{ label: string; project: string; source?: IntegrationSource | undefined }
	>
}
type Network = 'mainnet' | 'moderato'

const registryUrl =
	'https://github.com/tempoxyz/integration-list/releases/latest/download/registry.json'
const maxBytes = 1024 * 1024
const tempoNetworks: Partial<Record<TempoEnv, Network>> = {
	mainnet: 'mainnet',
	testnet: 'moderato',
}
const pattern = {
	name: /^[a-z][a-z0-9-]{0,38}$/,
	label: /^[A-Za-z0-9](?:[A-Za-z0-9 ._()&/+'-]{0,62}[A-Za-z0-9._()&/+'-])?$/,
	address: /^0x[0-9a-f]{40}$/,
	repo: /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/\w[\w.-]{0,99}$/,
	rev: /^[0-9a-f]{40}$/,
	// Relative file path without empty, `.` or `..` segments.
	path: /^(?!(?:.*\/)?\.{0,2}(?:\/|$))[\w@./+-]{1,256}$/,
}

const is = (re: RegExp, value: unknown): value is string =>
	typeof value === 'string' && re.test(value)
const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {}
const isBuiltIn = (address: Address.Address) =>
	Boolean(getAccountTag(address)) ||
	contractRegistry.has(address) ||
	isZonePortalAddress(address)

/** Valid projects and contracts of one network. Skips invalid entries and built-in addresses. */
export function parseIntegrations(
	data: unknown,
	network: Network,
): Integrations {
	const integrations: Integrations = { projects: {}, contracts: {} }
	const registry = record(data)
	if (registry.version !== 1) return integrations
	for (const [name, value] of Object.entries(record(registry.projects))) {
		const { display_name: displayName, repo, networks } = record(value)
		if (!is(pattern.name, name) || !is(pattern.label, displayName)) continue
		const contracts = record(record(networks)[network])
		for (const [address, entry] of Object.entries(contracts)) {
			const { label, source } = record(entry)
			if (
				!is(pattern.address, address) ||
				!is(pattern.label, label) ||
				integrations.contracts[address] ||
				isBuiltIn(address as Address.Address)
			)
				continue
			const { repo: sourceRepo, rev, path } = record(source)
			integrations.contracts[address] = {
				label,
				project: name,
				source:
					is(pattern.repo, sourceRepo) &&
					is(pattern.rev, rev) &&
					is(pattern.path, path)
						? { repo: sourceRepo, rev, path }
						: undefined,
			}
			integrations.projects[name] = {
				displayName,
				repo: is(pattern.repo, repo) ? repo : undefined,
			}
		}
	}
	return integrations
}

async function loadIntegrations(): Promise<Record<Network, Integrations>> {
	const response = await fetch(registryUrl, {
		signal: AbortSignal.timeout(3000),
		cf: { cacheEverything: true, cacheTtl: 300 },
	})
	if (!response.ok || !response.body)
		throw new Error(`Registry returned ${response.status}`)
	let size = 0
	const body = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.length
				if (size > maxBytes) throw new Error('Oversized registry')
				controller.enqueue(chunk)
			},
		}),
	)
	const data = await new Response(body).json()
	return {
		mainnet: parseIntegrations(data, 'mainnet'),
		moderato: parseIntegrations(data, 'moderato'),
	}
}

/** Drops a leading project name from a label shown next to the project tag. */
export const shortLabel = (label: string, project?: string) =>
	project && label.startsWith(`${project} `)
		? label.slice(project.length + 1)
		: label

export const empty: Integrations = { projects: {}, contracts: {} }
let snapshot: Record<Network, Integrations> | undefined
let pending: Promise<void> | undefined
let refreshAt = 0

/**
 * The current network's registry, refreshed in the background every 5 minutes.
 * Callers share the first load and get an empty registry while it fails.
 */
export async function getIntegrations(): Promise<Integrations> {
	const network = tempoNetworks[getTempoEnv()]
	if (!network) return empty
	if (Date.now() >= refreshAt) {
		refreshAt = Date.now() + 30_000
		pending = loadIntegrations().then(
			(loaded) => {
				snapshot = loaded
				refreshAt = Date.now() + 300_000
			},
			(error) => console.error('Failed to refresh integrations', error),
		)
	}
	if (!snapshot) await pending
	return snapshot?.[network] ?? empty
}

export const fetchIntegrations = createServerFn({ method: 'GET' }).handler(() =>
	getIntegrations(),
)
