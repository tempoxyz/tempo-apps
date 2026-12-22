import type * as Address from 'ox/Address'
import * as z from 'zod/mini'

export const TIP403_MEMBERS_LIMIT = { min: 5, max: 100 } as const
export const TIP403_QUERY_MAX_LENGTH = 100

export type Tip403PolicyType = 'whitelist' | 'blacklist' | 'compound'

export function parseTip403PolicyId(value: string): string | undefined {
	if (!/^\d{1,20}$/.test(value)) return undefined
	try {
		const id = BigInt(value)
		if (id < 0n || id > 2n ** 64n - 1n) return undefined
		return id.toString()
	} catch {
		return undefined
	}
}

export function clampTip403Page(value: number): number {
	return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.trunc(value)))
}

export function clampTip403Limit(value: number): number {
	const { min, max } = TIP403_MEMBERS_LIMIT
	return Math.min(max, Math.max(min, Math.trunc(value)))
}

export const fetchTip403PolicyInputSchema = z.object({
	policyId: z
		.string()
		.check(z.refine((value) => parseTip403PolicyId(value) !== undefined)),
	page: z.number().check(z.int(), z.gte(1)),
	limit: z.pipe(z.number(), z.transform(clampTip403Limit)),
	query: z.string().check(z.maxLength(TIP403_QUERY_MAX_LENGTH)),
})

export function parseTip403PolicyType(value: number): Tip403PolicyType {
	if (value === 0) return 'whitelist'
	if (value === 1) return 'blacklist'
	return 'compound'
}

export function updateTip403Member(
	members: Map<string, Address.Address>,
	account: Address.Address,
	active: boolean,
) {
	const key = account.toLowerCase()
	if (active) members.set(key, account)
	else members.delete(key)
}
