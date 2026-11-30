import type { Hex } from 'ox'
import {
	isZoneAuthorizationUsable,
	parseZoneAuthorizationToken,
	zoneAuthorizationHeader,
} from '#lib/domain/zone-auth'
import { parseZoneId } from '#lib/domain/zones'
import { ZoneRpcError } from '#lib/server/zone-rpc'
import { zHash } from '#lib/zod'

const noStore = { 'cache-control': 'no-store' }

export function zoneJson(body: unknown, status = 200): Response {
	return new Response(body === undefined ? '{}' : JSON.stringify(body), {
		status,
		headers: { ...noStore, 'content-type': 'application/json' },
	})
}

export function zoneError(message: string, status: number): Response {
	return zoneJson({ error: message }, status)
}

export type ZoneRequest = {
	zoneId: bigint
	chainId: bigint
	hash: Hex.Hex
	token: Hex.Hex
}

/**
 * Validates a Zone link request: the path's Zone and hash, and a token in
 * `x-authorization-token` scoped to that Zone and valid for at most an hour.
 */
export function readZoneRequest(
	params: { zoneId: string; hash: string },
	request: Request,
): ZoneRequest | Response {
	const zoneId = parseZoneId(params.zoneId)
	const hash = zHash().safeParse(params.hash)
	if (!zoneId || !hash.success) return zoneError('Invalid zone or hash', 400)

	const token = parseZoneAuthorizationToken(
		request.headers.get(zoneAuthorizationHeader) ?? '',
	)
	if (!token) return zoneError('Missing or malformed authorization', 401)
	if (!isZoneAuthorizationUsable(token, zoneId, Math.floor(Date.now() / 1000)))
		return zoneError('Authorization expired or for another zone', 401)

	return { zoneId, chainId: token.chainId, hash: hash.data, token: token.token }
}

export function zoneFailure(cause: unknown, label: string): Response {
	if (cause instanceof ZoneRpcError)
		return zoneError(cause.message, cause.status)
	console.error(`${label} error:`, cause)
	return zoneError(`Failed to load ${label}`, 500)
}
