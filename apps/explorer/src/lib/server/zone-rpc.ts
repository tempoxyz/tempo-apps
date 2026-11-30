import type { Hex } from 'ox'
import type { RpcTransaction, RpcTransactionReceipt } from 'viem'
import { zonePortalReadAbi } from '#lib/abis'
import { zoneAuthorizationHeader } from '#lib/domain/zone-auth'
import { getZonePortalAddress } from '#lib/domain/zones'
import { getBatchedClient } from '#wagmi.config'

export type ZoneTransactionResponse = {
	zoneId: string
	transaction: RpcTransaction | null
	receipt: RpcTransactionReceipt | null
}

export class ZoneRpcError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message)
	}
}

/** The Zone's RPC URL, as its portal on Tempo publishes it. HTTPS only. */
export async function fetchZoneRpcUrl(zoneId: bigint): Promise<URL> {
	const value = await getBatchedClient()
		.readContract({
			address: getZonePortalAddress(zoneId),
			abi: zonePortalReadAbi,
			functionName: 'rpcUrl',
		})
		.catch(() => {
			throw new ZoneRpcError('Zone not found', 404)
		})

	const url = URL.canParse(value) ? new URL(value) : undefined
	if (url?.protocol !== 'https:')
		throw new ZoneRpcError('Zone has no HTTPS RPC URL', 404)
	return url
}

async function zoneRpcRequest<result>(
	url: URL,
	token: Hex.Hex,
	method: string,
	params: unknown[],
): Promise<result> {
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			[zoneAuthorizationHeader]: token,
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
		redirect: 'error',
	})
	if (response.status === 401 || response.status === 403)
		throw new ZoneRpcError('Authorization rejected by the Zone', 403)
	if (!response.ok)
		throw new ZoneRpcError(`Zone RPC returned ${response.status}`, 502)

	const body = (await response.json()) as {
		result?: result
		error?: { message?: string }
	}
	if (body.error)
		throw new ZoneRpcError(body.error.message ?? 'Zone RPC error', 502)
	return body.result as result
}

/**
 * Reads a Zone transaction and its receipt as the token's account. The Zone
 * RPC returns null for transactions the account did not send.
 */
export async function fetchZoneTransaction(params: {
	zoneId: bigint
	hash: Hex.Hex
	token: Hex.Hex
}): Promise<ZoneTransactionResponse> {
	const url = await fetchZoneRpcUrl(params.zoneId)
	const [transaction, receipt] = await Promise.all([
		zoneRpcRequest<RpcTransaction | null>(
			url,
			params.token,
			'eth_getTransactionByHash',
			[params.hash],
		),
		zoneRpcRequest<RpcTransactionReceipt | null>(
			url,
			params.token,
			'eth_getTransactionReceipt',
			[params.hash],
		),
	])
	return { zoneId: params.zoneId.toString(), transaction, receipt }
}
