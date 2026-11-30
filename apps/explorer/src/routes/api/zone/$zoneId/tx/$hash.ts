import { createFileRoute } from '@tanstack/react-router'
import {
	readZoneRequest,
	zoneFailure,
	zoneJson,
} from '#lib/server/zone-request'
import {
	fetchZoneTransaction,
	type ZoneTransactionResponse,
} from '#lib/server/zone-rpc'

export const Route = createFileRoute('/api/zone/$zoneId/tx/$hash')({
	server: {
		handlers: {
			// POST so the token travels in a header, never in a cacheable URL.
			POST: async ({ params, request }) => {
				const zoneRequest = readZoneRequest(params, request)
				if (zoneRequest instanceof Response) return zoneRequest
				try {
					const response = await fetchZoneTransaction(zoneRequest)
					return zoneJson(response satisfies ZoneTransactionResponse)
				} catch (cause) {
					return zoneFailure(cause, 'Zone transaction')
				}
			},
		},
	},
})
