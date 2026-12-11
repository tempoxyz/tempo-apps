import type { Address } from 'ox'

/**
 * Earn reward distributors, with the vault they pay interest for and its
 * share token (the vault's earnShare()). Taken from the
 * MerkleDistributorInstalled events of the distributor factory
 * 0x04fe080546c7fae60bd41c131600f824d54f464b on mainnet (as of block
 * 46600664); add new ones from that factory's events. A sender's own answer
 * to earnVault() can't be trusted: any contract can return a real vault.
 */
const KNOWN_EARN_DISTRIBUTORS: ReadonlyMap<
	string,
	{ vault: string; share: string }
> = new Map([
	[
		'0x6c857bf1fe7de1bc1d5c639c721b2633f8fe34f3',
		{
			vault: '0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f',
			share: '0x20c000000000000000000000baac91f6ca72f768',
		},
	],
	[
		'0xa65c6ed737b52543123817977d8d2c0e554bfc2d',
		{
			vault: '0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f',
			share: '0x20c000000000000000000000baac91f6ca72f768',
		},
	],
	[
		'0x53be019722acea7fff9091f15cb383b4e6dbb0c7',
		{
			vault: '0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f',
			share: '0x20c000000000000000000000baac91f6ca72f768',
		},
	],
	[
		'0xb7a9dfc2522f4c5d59547ea3b5662109c01fc114',
		{
			vault: '0x7fc6f9b52e556fea3ac594e5c895b21c828181e3',
			share: '0x20c000000000000000000000b97f3aa2bfaaa64b',
		},
	],
	[
		'0xb656837f0192cdee96defda187f176591d04adf4',
		{
			vault: '0x7fc6f9b52e556fea3ac594e5c895b21c828181e3',
			share: '0x20c000000000000000000000b97f3aa2bfaaa64b',
		},
	],
])

/**
 * Whether a transfer of `token` from `from` is an Earn interest payout: a
 * known distributor sending its own vault's share token. Any token contract
 * can log a Transfer from a distributor, so the token must match too.
 */
export function isEarnInterestPayout(from: string, token: string): boolean {
	return (
		KNOWN_EARN_DISTRIBUTORS.get(from.toLowerCase())?.share ===
		token.toLowerCase()
	)
}

/** The share token a known Earn distributor pays out, if it is known. */
export function knownEarnShareOf(
	distributor: string,
): Address.Address | undefined {
	return KNOWN_EARN_DISTRIBUTORS.get(distributor.toLowerCase())?.share as
		| Address.Address
		| undefined
}
