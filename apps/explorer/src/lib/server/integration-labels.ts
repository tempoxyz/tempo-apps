import { createServerFn } from '@tanstack/react-start'
import { unzipSync } from 'fflate'
import type { Address } from 'ox'
import { parse } from 'toml'
import { getAccountTag } from '#lib/account'
import { contractRegistry } from '#lib/domain/contracts'
import { isZonePortalAddress } from '#lib/domain/zones'
import { getTempoEnv } from '#lib/env'

export type IntegrationLabels = Record<string, string>
type Snapshot = { mainnet: IntegrationLabels; moderato: IntegrationLabels }

const registry =
	'https://codeload.github.com/tempoxyz/integration-list/zip/refs/heads/main'
const maxBytes = 5 * 1024 * 1024
let snapshot: Snapshot = { mainnet: {}, moderato: {} }
let refreshAt = 0

// Read one revision for both networks. Never extract files or run registry code.
export function readIntegrationLabels(bytes: Uint8Array): Snapshot {
	const labels: Snapshot = { mainnet: {}, moderato: {} }
	let count = 0
	const files = unzipSync(bytes, {
		filter(file) {
			if (
				!/^[^/]+\/protocols\/[a-z][a-z0-9-]{0,38}\/manifest\.toml$/.test(
					file.name,
				)
			)
				return false
			if (++count > 256 || file.originalSize > 16384)
				throw new Error('Oversized registry')
			return true
		},
	})
	const decoder = new TextDecoder('utf-8', { fatal: true })
	for (const file of Object.values(files)) {
		const { addresses } = parse(decoder.decode(file), { maxDepth: 8 })
		for (const chain of ['mainnet', 'moderato'] as const) {
			for (const [key, label] of Object.entries(addresses?.[chain] ?? {})) {
				if (
					!/^0x[0-9a-fA-F]{40}$/.test(key) ||
					typeof label !== 'string' ||
					!/^[A-Za-z0-9][A-Za-z0-9 ._()&/+'-]{0,63}$/.test(label) ||
					label.trim() !== label
				)
					throw new Error('Invalid integration label')
				const address = key.toLowerCase() as Address.Address
				if (
					getAccountTag(address) ||
					contractRegistry.has(address) ||
					isZonePortalAddress(address)
				)
					continue
				if (labels[chain][address])
					throw new Error('Duplicate integration address')
				labels[chain][address] = label
			}
		}
	}
	return labels
}

async function loadSnapshot(): Promise<Snapshot> {
	const response = await fetch(registry, {
		signal: AbortSignal.timeout(3000),
		cf: { cacheEverything: true, cacheTtl: 300 },
	})
	if (!response.ok || !response.body)
		throw new Error(`Registry returned ${response.status}`)
	let size = 0
	const bounded = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.length
				if (size > maxBytes) throw new Error('Oversized registry archive')
				controller.enqueue(chunk)
			},
		}),
	)
	return readIntegrationLabels(
		new Uint8Array(await new Response(bounded).arrayBuffer()),
	)
}

export async function getIntegrationLabels(): Promise<IntegrationLabels> {
	const env = getTempoEnv()
	if (env !== 'mainnet' && env !== 'testnet') return {}
	if (Date.now() >= refreshAt) {
		refreshAt = Date.now() + 30_000
		try {
			snapshot = await loadSnapshot()
			refreshAt = Date.now() + 300_000
		} catch (error) {
			console.error('Failed to refresh integration labels', error)
		}
	}
	return snapshot[env === 'mainnet' ? 'mainnet' : 'moderato']
}

export const fetchIntegrationLabels = createServerFn({ method: 'GET' }).handler(
	() => getIntegrationLabels(),
)
