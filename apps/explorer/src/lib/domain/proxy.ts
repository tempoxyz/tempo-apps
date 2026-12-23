import type { Address, Hex } from 'ox'
import { getAddress, type Abi } from 'viem'

// EIP-1967 storage slots
const IMPLEMENTATION_SLOT =
	'0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' as const
const BEACON_SLOT =
	'0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50' as const

// EIP-1822 (UUPS) slot
const PROXIABLE_SLOT =
	'0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7' as const

// Common proxy function ABIs
const IMPLEMENTATION_ABI = [
	{
		inputs: [],
		name: 'implementation',
		outputs: [{ name: '', type: 'address' }],
		stateMutability: 'view',
		type: 'function',
	},
] as const

const BEACON_IMPLEMENTATION_ABI = [
	{
		inputs: [],
		name: 'childImplementation',
		outputs: [{ name: '', type: 'address' }],
		stateMutability: 'view',
		type: 'function',
	},
] as const

export type ProxyType =
	| 'EIP-1967'
	| 'EIP-1822'
	| 'Beacon'
	| 'Legacy'
	| 'EIP-1167'

export type ProxyInfo = {
	isProxy: boolean
	type?: ProxyType
	implementationAddress?: Address.Address
	beaconAddress?: Address.Address
	/**
	 * True only when the visited address's runtime code proves it delegates to
	 * `implementationAddress`. Storage slots and `implementation()` return
	 * values are written by the contract itself, so on their own they are a
	 * claim, not proof: any contract can report any implementation.
	 */
	delegationVerified: boolean
}

// ERC-1167 minimal proxy runtime: the implementation address sits between
// the prefix and suffix, and the code does nothing but delegate to it.
const MINIMAL_PROXY_PREFIX = '0x363d3d373d3d3d363d73'
const MINIMAL_PROXY_SUFFIX = '5af43d82803e903d91602b57fd5bf3'

/**
 * Return the implementation of an exact ERC-1167 minimal proxy runtime, or
 * undefined for any other code.
 */
export function getMinimalProxyImplementation(
	code: Hex.Hex | undefined,
): Address.Address | undefined {
	if (!code) return undefined
	const lower = code.toLowerCase()
	if (
		lower.length !==
			MINIMAL_PROXY_PREFIX.length + 40 + MINIMAL_PROXY_SUFFIX.length ||
		!lower.startsWith(MINIMAL_PROXY_PREFIX) ||
		!lower.endsWith(MINIMAL_PROXY_SUFFIX)
	)
		return undefined
	const implementation = `0x${lower.slice(MINIMAL_PROXY_PREFIX.length, MINIMAL_PROXY_PREFIX.length + 40)}`
	try {
		return getAddress(implementation) as Address.Address
	} catch {
		return undefined
	}
}

// Use a generic client type that works with wagmi's PublicClient
type Client = {
	getStorageAt: (args: {
		address: `0x${string}`
		slot: `0x${string}`
	}) => Promise<`0x${string}` | undefined>
	getCode: (args: {
		address: `0x${string}`
	}) => Promise<`0x${string}` | undefined>
	// biome-ignore lint/suspicious/noExplicitAny: wagmi client type compatibility
	readContract: (args: any) => Promise<unknown>
}

async function readCode(
	client: Client,
	address: Address.Address,
): Promise<Hex.Hex | undefined> {
	try {
		return (await client.getCode({ address: address as `0x${string}` })) as
			| Hex.Hex
			| undefined
	} catch {
		return undefined
	}
}

function extractAddressFromSlot(
	slotValue: Hex.Hex,
): Address.Address | undefined {
	if (
		!slotValue ||
		slotValue === '0x' ||
		slotValue ===
			'0x0000000000000000000000000000000000000000000000000000000000000000'
	) {
		return undefined
	}
	try {
		// Slot value is 32 bytes, address is last 20 bytes
		const addressHex = `0x${slotValue.slice(-40)}` as `0x${string}`
		const address = getAddress(addressHex)
		if (address === '0x0000000000000000000000000000000000000000') {
			return undefined
		}
		return address as Address.Address
	} catch {
		return undefined
	}
}

async function readStorageSlot(
	client: Client,
	address: Address.Address,
	slot: Hex.Hex,
): Promise<Hex.Hex | null> {
	try {
		const value = await client.getStorageAt({
			address: address as `0x${string}`,
			slot: slot as `0x${string}`,
		})
		return (value as Hex.Hex) || null
	} catch {
		return null
	}
}

async function tryCallImplementation(
	client: Client,
	address: Address.Address,
	abi: readonly unknown[],
): Promise<Address.Address | undefined> {
	try {
		const result = await client.readContract({
			address: address as `0x${string}`,
			abi: abi as Abi,
			functionName: (abi as Array<{ name: string }>)[0].name,
		})
		if (result && typeof result === 'string') {
			return getAddress(result) as Address.Address
		}
	} catch {
		// Method doesn't exist or failed
	}
	return undefined
}

/**
 * Detect if an address is a proxy contract and resolve its implementation.
 *
 * Only an exact ERC-1167 runtime sets `delegationVerified`. Slot and
 * `implementation()` matches are returned unverified so the UI can warn
 * before using another contract's ABI for writes to this address.
 */
export async function detectProxy(
	client: Client,
	address: Address.Address,
): Promise<ProxyInfo> {
	const [code, implSlotValue, beaconSlotValue, uupsSlotValue] =
		await Promise.all([
			readCode(client, address),
			readStorageSlot(client, address, IMPLEMENTATION_SLOT),
			readStorageSlot(client, address, BEACON_SLOT),
			readStorageSlot(client, address, PROXIABLE_SLOT),
		])

	// 0. ERC-1167 minimal proxy: the code itself names the implementation.
	const minimalImpl = getMinimalProxyImplementation(code)
	if (minimalImpl) {
		return {
			isProxy: true,
			type: 'EIP-1167',
			implementationAddress: minimalImpl,
			delegationVerified: true,
		}
	}

	// 1. Check EIP-1967 implementation slot
	if (implSlotValue) {
		const implAddress = extractAddressFromSlot(implSlotValue)
		if (implAddress) {
			return {
				isProxy: true,
				type: 'EIP-1967',
				implementationAddress: implAddress,
				delegationVerified: false,
			}
		}
	}

	// 2. Check EIP-1967 beacon slot
	if (beaconSlotValue) {
		const beaconAddress = extractAddressFromSlot(beaconSlotValue)
		if (beaconAddress) {
			const [beaconImplAddress, altBeaconImplAddress] = await Promise.all([
				tryCallImplementation(client, beaconAddress, BEACON_IMPLEMENTATION_ABI),
				tryCallImplementation(client, beaconAddress, IMPLEMENTATION_ABI),
			])
			const resolvedAddr = beaconImplAddress ?? altBeaconImplAddress
			if (resolvedAddr) {
				return {
					isProxy: true,
					type: 'Beacon',
					implementationAddress: resolvedAddr,
					beaconAddress,
					delegationVerified: false,
				}
			}
		}
	}

	// 3. Check EIP-1822 (UUPS) slot
	if (uupsSlotValue) {
		const implAddress = extractAddressFromSlot(uupsSlotValue)
		if (implAddress) {
			return {
				isProxy: true,
				type: 'EIP-1822',
				implementationAddress: implAddress,
				delegationVerified: false,
			}
		}
	}

	// 4. Try legacy proxy patterns via function calls
	const legacyImplAddress = await tryCallImplementation(
		client,
		address,
		IMPLEMENTATION_ABI,
	)
	if (legacyImplAddress) {
		return {
			isProxy: true,
			type: 'Legacy',
			implementationAddress: legacyImplAddress,
			delegationVerified: false,
		}
	}

	return { isProxy: false, delegationVerified: false }
}
