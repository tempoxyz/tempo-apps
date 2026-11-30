import { createFileRoute } from '@tanstack/react-router'
import * as Json from 'ox/Json'
import { readZoneRequest, zoneFailure } from '#lib/server/zone-request'
import { fetchZoneReceipt } from '#lib/server/zone-rpc'

export const Route = createFileRoute('/api/zone/$zoneId/receipt/$hash')({
	server: {
		handlers: {
			// POST so the token travels in a header, never in a cacheable URL.
			POST: async ({ params, request }) => {
				const zoneRequest = readZoneRequest(params, request)
				if (zoneRequest instanceof Response) return zoneRequest
				try {
					const receipt = await fetchZoneReceipt(zoneRequest)
					// Events carry bigint amounts, which ox's Json round-trips.
					return new Response(Json.stringify({ receipt }), {
						headers: {
							'cache-control': 'no-store',
							'content-type': 'application/json',
						},
					})
				} catch (cause) {
					return zoneFailure(cause, 'Zone receipt')
				}
			},
		},
	},
})
