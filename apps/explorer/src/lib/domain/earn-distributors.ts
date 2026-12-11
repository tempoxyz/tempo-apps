/**
 * Earn reward distributors, by the vault they pay interest for. Taken from
 * the MerkleDistributorInstalled events of the distributor factory
 * 0x04fe080546c7fae60bd41c131600f824d54f464b on mainnet (as of block
 * 46600664); add new ones from that factory's events. A sender's own answer
 * to earnVault() can't be trusted: any contract can return a real vault.
 */
export const KNOWN_EARN_DISTRIBUTORS: ReadonlyMap<string, string> = new Map([
	[
		'0x6c857bf1fe7de1bc1d5c639c721b2633f8fe34f3',
		'0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f',
	],
	[
		'0xa65c6ed737b52543123817977d8d2c0e554bfc2d',
		'0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f',
	],
	[
		'0x53be019722acea7fff9091f15cb383b4e6dbb0c7',
		'0xd730394f3bb85a4828e35fc5e361dcc9f894fa4f',
	],
	[
		'0xb7a9dfc2522f4c5d59547ea3b5662109c01fc114',
		'0x7fc6f9b52e556fea3ac594e5c895b21c828181e3',
	],
	[
		'0xb656837f0192cdee96defda187f176591d04adf4',
		'0x7fc6f9b52e556fea3ac594e5c895b21c828181e3',
	],
])

/** Whether an address is a known Earn reward distributor. */
export function isKnownEarnDistributor(address: string): boolean {
	return KNOWN_EARN_DISTRIBUTORS.has(address.toLowerCase())
}
