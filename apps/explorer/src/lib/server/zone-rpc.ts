import type { Address, Hex } from 'ox'
import {
	formatTransaction,
	formatTransactionReceipt,
	hexToBigInt,
	type RpcBlock,
	type RpcTransaction,
	type RpcTransactionReceipt,
} from 'viem'
import { type KnownEvent, parseKnownEvents } from '#lib/domain/known-events'
import * as Tip20 from '#lib/domain/tip20'
import { zoneAuthorizationHeader } from '#lib/domain/zone-auth'
import { tempoApi } from '#lib/server/env'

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

/**
 * Headers for Tempo API's account-token path. The explorer's API key is left
 * out so the request is decided by the caller's token alone, never by a key's
 * Zone delegation. Edge access headers (devnet) still go.
 */
function accountTokenHeaders(token: Hex.Hex): Record<string, string> {
	const { 'tempo-api-key': _key, ...headers } = tempoApi.headers ?? {}
	return {
		...headers,
		'content-type': 'application/json',
		[zoneAuthorizationHeader]: token,
	}
}

async function zoneRpcRequest<result>(
	chainId: bigint,
	token: Hex.Hex,
	method: string,
	params: unknown[],
): Promise<result> {
	const response = await fetch(`${tempoApi.url}/rpc/${chainId}`, {
		method: 'POST',
		headers: accountTokenHeaders(token),
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
		// Workers support only follow and manual; a redirect is treated as an error below.
		redirect: 'manual',
	})
	if (response.status === 401 || response.status === 403)
		throw new ZoneRpcError('Authorization rejected', 403)
	if (response.status === 404)
		throw new ZoneRpcError('Zone not served by Tempo API', 404)
	if (!response.ok)
		throw new ZoneRpcError(
			'The Zone rejected the authorization or is unavailable',
			502,
		)

	const body = (await response.json()) as {
		result?: result
		error?: { message?: string }
	}
	if (body.error)
		throw new ZoneRpcError(body.error.message ?? 'Zone RPC error', 502)
	return body.result as result
}

/**
 * Reads a Zone transaction and its receipt as the token's account, through
 * Tempo API's account-token path to the Zone's public redacted RPC. The Zone
 * verifies the token and returns null for transactions the account did not
 * send.
 */
export async function fetchZoneTransaction(params: {
	zoneId: bigint
	chainId: bigint
	hash: Hex.Hex
	token: Hex.Hex
}): Promise<ZoneTransactionResponse> {
	const [transaction, receipt] = await Promise.all([
		zoneRpcRequest<RpcTransaction | null>(
			params.chainId,
			params.token,
			'eth_getTransactionByHash',
			[params.hash],
		),
		zoneRpcRequest<RpcTransactionReceipt | null>(
			params.chainId,
			params.token,
			'eth_getTransactionReceipt',
			[params.hash],
		),
	])
	return { zoneId: params.zoneId.toString(), transaction, receipt }
}

export type ZoneReceipt = {
	zoneId: string
	hash: Hex.Hex
	sender: Address.Address
	blockNumber: bigint
	timestamp: bigint
	status: 'success' | 'reverted'
	events: KnownEvent[]
}

/**
 * A Zone receipt as the token's account sees it, with its known events
 * decoded. Zone TIP-20s live at the same addresses as on Tempo, so token
 * metadata is read from Tempo. Null when the account did not send it or it is
 * still pending.
 */
export async function fetchZoneReceipt(params: {
	zoneId: bigint
	chainId: bigint
	hash: Hex.Hex
	token: Hex.Hex
}): Promise<ZoneReceipt | null> {
	const { transaction: rpcTransaction, receipt: rpcReceipt } =
		await fetchZoneTransaction(params)
	if (!rpcTransaction || !rpcReceipt) return null

	const block = await zoneRpcRequest<RpcBlock | null>(
		params.chainId,
		params.token,
		'eth_getBlockByNumber',
		[rpcReceipt.blockNumber, false],
	)
	const receipt = formatTransactionReceipt(rpcReceipt)
	const transaction = formatTransaction(rpcTransaction)
	const getTokenMetadata = await Tip20.metadataFromLogs(receipt.logs)

	return {
		zoneId: params.zoneId.toString(),
		hash: receipt.transactionHash,
		sender: receipt.from,
		blockNumber: receipt.blockNumber,
		timestamp: block?.timestamp ? hexToBigInt(block.timestamp) : 0n,
		status: receipt.status,
		events: parseKnownEvents(receipt, {
			transaction,
			getTokenMetadata,
			viewer: receipt.from,
		}),
	}
}
