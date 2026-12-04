import type { Address } from 'ox'

export type RetiredToken = {
	/** The token that replaced it. */
	replacement: Address.Address
	replacementSymbol: string
}

/** Retired TIP-20s by chain: still onchain, but replaced and no longer in use. */
const retired: Partial<Record<number, Record<string, RetiredToken>>> = {
	// Mainnet's legacy machineUSD (MACHUSD), replaced 1:1 by MACH.
	4217: {
		'0x20c0000000000000000000006637932de5413804': {
			replacement: '0x20c000000000000000000000f37de3740ADec032',
			replacementSymbol: 'MACH',
		},
	},
}

/** Returns the retired token's replacement, or undefined if the token is not retired. */
export function getRetiredToken(
	chainId: number,
	address: string,
): RetiredToken | undefined {
	return retired[chainId]?.[address.toLowerCase()]
}
