import { formatUnits } from 'viem'

/** Format native token units without losing precision to a floating-point number. */
export function formatTokenSupply(
	totalSupply: string | undefined,
	decimals: number,
): string {
	if (totalSupply === undefined) return 'Unavailable'
	const [integer = '0', fraction] = formatUnits(
		BigInt(totalSupply),
		decimals,
	).split('.')
	const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
	return fraction ? `${grouped}.${fraction}` : grouped
}
