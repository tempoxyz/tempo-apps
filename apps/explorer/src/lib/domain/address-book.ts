import type { Address } from 'ox'
import {
	precompileRegistry,
	systemContractRegistry,
	tip20ContractRegistry,
} from '#lib/domain/contracts.ts'
import { getZonePortalId, isZonePortalAddress } from '#lib/domain/zones.ts'

export type AddressBookEntry = {
	address: Address.Address
	name: string
	description?: string | undefined
}

const pathUsdAddress = '0x20c0000000000000000000000000000000000000'

/** Public addresses that aren't contracts in the registries. */
const extraEntries: readonly AddressBookEntry[] = [
	{
		address: '0x58aa7ce42e1d13b2919e2ac7e006c4fbc171442c',
		name: 'Tempo API Fee Payer',
		description: 'Sponsors fees for transactions sent through api.tempo.xyz',
	},
]

/**
 * Public, chain-independent Tempo addresses (precompiles, system contracts,
 * pathUSD and Tempo's fee payer), keyed by lowercase address.
 *
 * Other TIP-20 tokens are left out: their names come from the token itself, and
 * the registry's testnet names don't hold on every chain.
 */
export const addressBook: ReadonlyMap<Address.Address, AddressBookEntry> =
	new Map(
		[
			...[...precompileRegistry.values()],
			...[...systemContractRegistry.values()],
			...[tip20ContractRegistry.get(pathUsdAddress)].filter(
				(info) => info !== undefined,
			),
		]
			.map(
				(info): AddressBookEntry => ({
					address: info.address,
					name: info.name,
					description: info.description,
				}),
			)
			.concat(extraEntries)
			.map((entry) => [entry.address.toLowerCase() as Address.Address, entry]),
	)

/** The address book's entry for an address, if it has one (case-insensitive). */
export function getAddressBookEntry(
	address: Address.Address | undefined,
): AddressBookEntry | undefined {
	if (!address) return undefined
	const entry = addressBook.get(address.toLowerCase() as Address.Address)
	if (entry) return entry
	if (isZonePortalAddress(address))
		return {
			address,
			name: `Zone ${getZonePortalId(address)} Portal`,
		}
	return undefined
}

/** The name to show for an address instead of its hex, if it has one. */
export function getAddressLabel(
	address: Address.Address | undefined,
): string | undefined {
	return getAddressBookEntry(address)?.name
}
