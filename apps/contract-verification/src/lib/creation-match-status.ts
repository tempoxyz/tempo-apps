/**
 * Reports how a contract's creation bytecode matched. Returns null when it was never matched
 * against the deployment, so callers do not mistake compiler output for deployed initcode.
 */
export function getCreationMatchStatus(row: {
	creationMatch: boolean
	creationMetadataMatch: boolean | null
}): 'exact_match' | 'match' | null {
	if (!row.creationMatch) return null
	return row.creationMetadataMatch ? 'exact_match' : 'match'
}
