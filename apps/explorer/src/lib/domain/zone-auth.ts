import type { Hex } from 'ox'

/** Header the Zone RPC reads the authorization token from. */
export const zoneAuthorizationHeader = 'x-authorization-token'

/** version (1) + zoneId (4) + chainId (8) + issuedAt (8) + expiresAt (8). */
const tokenFieldsBytes = 29

export type ZoneAuthorizationToken = {
	token: Hex.Hex
	/** 0 means the token is valid for any zone. */
	zoneId: number
	chainId: bigint
	issuedAt: number
	expiresAt: number
}

/**
 * Parses a Zone RPC authorization token:
 * `<signature><version:1><zoneId:4><chainId:8><issuedAt:8><expiresAt:8>`.
 * Only reads the fixed fields; the Zone RPC verifies the signature.
 */
export function parseZoneAuthorizationToken(
	value: string,
): ZoneAuthorizationToken | null {
	const token = (
		value.startsWith('0x') ? value : `0x${value}`
	).toLowerCase() as Hex.Hex
	if (!/^0x([0-9a-f]{2})+$/.test(token)) return null
	if ((token.length - 2) / 2 <= tokenFieldsBytes) return null

	const fields = token.slice(-tokenFieldsBytes * 2)
	if (fields.slice(0, 2) !== '00') return null

	return {
		token,
		zoneId: Number.parseInt(fields.slice(2, 10), 16),
		chainId: BigInt(`0x${fields.slice(10, 26)}`),
		issuedAt: Number(BigInt(`0x${fields.slice(26, 42)}`)),
		expiresAt: Number(BigInt(`0x${fields.slice(42, 58)}`)),
	}
}

/** Longest validity a link token may have. Links should be short-lived. */
export const maxZoneLinkValiditySeconds = 60 * 60

/**
 * Whether a link token can authorize reads on `zoneId` at `now` (unix
 * seconds). Links accept only tokens scoped to that one Zone and valid for at
 * most an hour, stricter than the Zone RPC itself.
 */
export function isZoneAuthorizationUsable(
	token: ZoneAuthorizationToken,
	zoneId: bigint,
	now: number,
): boolean {
	if (BigInt(token.zoneId) !== zoneId) return false
	if (token.expiresAt - token.issuedAt > maxZoneLinkValiditySeconds)
		return false
	return token.expiresAt > now
}

/**
 * Reads the token from a URL fragment such as `#auth=0x…`. The fragment is
 * never sent to servers, so the token stays out of request logs and referrers.
 */
export function readZoneAuthorizationFragment(
	fragment: string,
): string | undefined {
	const value = new URLSearchParams(fragment.replace(/^#/, '')).get('auth')
	return value || undefined
}
