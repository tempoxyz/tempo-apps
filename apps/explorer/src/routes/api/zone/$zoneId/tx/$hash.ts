import { createFileRoute } from '@tanstack/react-router'
import {
	isZoneAuthorizationUsable,
	parseZoneAuthorizationToken,
	zoneAuthorizationHeader,
} from '#lib/domain/zone-auth'
import { parseZoneId } from '#lib/domain/zones'
import {
	fetchZoneTransaction,
	ZoneRpcError,
	type ZoneTransactionResponse,
} from '#lib/server/zone-rpc'
import { zHash } from '#lib/zod'

const noStore = { 'cache-control': 'no-store' }

function error(message: string, status: number) {
	return Response.json({ error: message }, { status, headers: noStore })
}

export const Route = createFileRoute('/api/zone/$zoneId/tx/$hash')({
	server: {
		handlers: {
			// POST so the token travels in a header, never in a cacheable URL.
			POST: async ({ params, request }) => {
				const zoneId = parseZoneId(params.zoneId)
				const hash = zHash().safeParse(params.hash)
				if (!zoneId || !hash.success) return error('Invalid zone or hash', 400)

				const token = parseZoneAuthorizationToken(
					request.headers.get(zoneAuthorizationHeader) ?? '',
				)
				if (!token) return error('Missing or malformed authorization', 401)
				if (
					!isZoneAuthorizationUsable(
						token,
						zoneId,
						Math.floor(Date.now() / 1000),
					)
				)
					return error('Authorization expired or for another zone', 401)

				try {
					const response = await fetchZoneTransaction({
						zoneId,
						chainId: token.chainId,
						hash: hash.data,
						token: token.token,
					})
					return Response.json(response satisfies ZoneTransactionResponse, {
						headers: noStore,
					})
				} catch (cause) {
					if (cause instanceof ZoneRpcError)
						return error(cause.message, cause.status)
					console.error('Zone transaction error:', cause)
					return error('Failed to load Zone transaction', 500)
				}
			},
		},
	},
})
