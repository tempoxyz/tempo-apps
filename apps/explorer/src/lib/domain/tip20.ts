import type { Address } from 'ox'
import type { Log } from 'viem'
import { parseEventLogs } from 'viem'
import { readContract } from 'wagmi/actions'
import { Abis } from '#lib/abis'
import { propAmmPairTokens } from '#lib/propamm'
import { Actions } from 'wagmi/tempo'
import type { Config } from 'wagmi'
import { getWagmiConfig } from '#wagmi.config.ts'

const abi = Object.values(Abis).flat()

const tip20Prefix = '0x20c000000'
export type Tip20Address = `${typeof tip20Prefix}${string}`
/** A TIP-20 address: the 12-byte `0x20c0…00` prefix followed by an 8-byte id. */
const tip20AddressPattern = /^0x20c00{20}[0-9a-f]{16}$/i
export function isTip20Address(address: string): address is Tip20Address {
	return tip20AddressPattern.test(address)
}

export type Metadata = Actions.token.getMetadata.ReturnValue

export type GetTip20MetadataFn = (
	address: Address.Address,
) => Metadata | undefined

export const logoUriAbi = [
	{
		type: 'function',
		name: 'logoURI',
		stateMutability: 'view',
		inputs: [],
		outputs: [{ type: 'string' }],
	},
] as const

export function resolveLogoURI(logoURI: string | null | undefined) {
	if (!logoURI) return undefined
	const trimmed = logoURI.trim()
	if (!trimmed) return undefined

	if (trimmed.startsWith('ipfs://')) {
		const path = trimmed.slice('ipfs://'.length).replace(/^ipfs\//, '')
		if (!path) return undefined
		return `https://ipfs.io/ipfs/${path}`
	}

	return trimmed
}

export async function fetchLogoURI(
	config: Config,
	token: Address.Address,
): Promise<string | undefined> {
	const logoURI = await readContract(config, {
		address: token,
		abi: logoUriAbi,
		functionName: 'logoURI',
	}).catch(() => undefined)

	return typeof logoURI === 'string' ? logoURI : undefined
}

export async function metadataFromLogs(
	logs: Log[],
	options?: { chainId?: number },
): Promise<GetTip20MetadataFn> {
	const events = parseEventLogs({ abi, logs })

	const tip20Addresses = events
		.map(({ address }) => address)
		.filter(isTip20Address)
	// propAMM quotes name their pair's tokens without a log from them.
	return metadataForTokens([
		...tip20Addresses,
		...propAmmPairTokens(options?.chainId, logs),
	])
}

export async function metadataForTokens(
	tokens: Address.Address[],
): Promise<GetTip20MetadataFn> {
	const tip20Addresses = [
		...new Map(
			tokens
				.filter(isTip20Address)
				.map((address) => [address.toLowerCase(), address]),
		).values(),
	]

	const config = getWagmiConfig()

	// TODO: investigate & consider batch/multicall
	const metadataResults = await Promise.all(
		tip20Addresses.map((token) =>
			Actions.token.getMetadata(config as Config, { token }),
		),
	)
	const map = new Map<string, Metadata>()
	for (const [index, address] of tip20Addresses.entries())
		map.set(address.toLowerCase(), metadataResults[index])

	return (address: Address.Address) => map.get(address.toLowerCase())
}
