/** Round native token units to whole tokens without floating-point precision loss. */
export function formatTokenSupply(
	totalSupply: string | undefined,
	decimals: number,
): string {
	if (totalSupply === undefined) return 'Unavailable'
	const scale = 10n ** BigInt(decimals)
	const rounded = (BigInt(totalSupply) + scale / 2n) / scale
	return rounded.toLocaleString('en-US')
}
