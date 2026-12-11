import type { Address } from 'ox'
import { KNOWN_EARN_DISTRIBUTORS } from '#lib/domain/earn-distributors'
import { fetchEarnPositions } from '#lib/server/address-balances'

/** What the Transfers tab adds to an Earn share movement. */
export type EarnTransferAnnotation = {
	/** An Earn interest payout to the account, from its vault's distributor. */
	kind?: 'earn-interest' | undefined
	/** The shares' worth in the vault's asset, at the account's current rate. */
	valuation?: { value: string; currency: string; decimals: number } | undefined
}

type TransferRow = {
	from: Address.Address
	to: Address.Address
	value: string
	token: { address: Address.Address }
}

/**
 * Earn shares are worth more than a dollar each (the vault's rate grows), so
 * one share must not read as $1. Interest arrives as shares sent by one of
 * the vault's known reward distributors.
 */
export async function annotateEarnTransfers<row extends TransferRow>(
	account: Address.Address,
	chainId: number,
	rows: readonly row[],
): Promise<Array<row & EarnTransferAnnotation>> {
	if (rows.length === 0) return [...rows]
	const positions = await fetchEarnPositions({
		address: account,
		chainId,
		limit: 50,
	}).catch(() => [])
	// Which vault each share token belongs to, kept even for closed (zero-share)
	// positions so a past payout keeps its label.
	const vaults = new Map(
		positions.flatMap((position) =>
			position.vaultAddress
				? [
						[
							position.shareToken.address.toLowerCase(),
							position.vaultAddress.toLowerCase(),
						] as const,
					]
				: [],
		),
	)
	// The current rate, only for open positions with well-formed amounts: one
	// bad position must not break the whole Transfers page.
	const rates = new Map(
		positions.flatMap((position) => {
			const { assetAmount, shareAmount, vaultAddress } = position
			const assets = parseAmount(assetAmount.amount)
			const shares = shareAmount ? parseAmount(shareAmount.amount) : undefined
			if (!vaultAddress || assets === undefined || !shares) return []
			return [
				[
					position.shareToken.address.toLowerCase(),
					{
						assets,
						shares,
						currency: assetAmount.currency,
						decimals: assetAmount.decimals,
					},
				] as const,
			]
		}),
	)

	return rows.map((row) => {
		const token = row.token.address.toLowerCase()
		const rate = rates.get(token)
		const value = parseAmount(row.value)
		const valuation =
			rate && value !== undefined
				? {
						value: ((value * rate.assets) / rate.shares).toString(),
						currency: rate.currency,
						decimals: rate.decimals,
					}
				: undefined
		// A known distributor's payout is interest whatever the holder holds now.
		// If the positions API knows the share token, its vault must match.
		const distributorVault = KNOWN_EARN_DISTRIBUTORS.get(row.from.toLowerCase())
		const vault = vaults.get(token)
		const isInterest =
			row.to.toLowerCase() === account.toLowerCase() &&
			distributorVault !== undefined &&
			(vault === undefined || vault === distributorVault)
		if (!valuation && !isInterest) return row
		return {
			...row,
			...(valuation ? { valuation } : {}),
			...(isInterest ? { kind: 'earn-interest' as const } : {}),
		}
	})
}

/** A non-negative integer amount, or undefined when malformed. */
function parseAmount(amount: string): bigint | undefined {
	if (!/^\d+$/.test(amount)) return undefined
	return BigInt(amount)
}
