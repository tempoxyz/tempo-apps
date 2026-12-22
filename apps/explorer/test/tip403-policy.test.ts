import * as Address from 'ox/Address'
import { describe, expect, it } from 'vitest'
import {
	clampTip403Limit,
	clampTip403Page,
	fetchTip403PolicyInputSchema,
	parseTip403PolicyId,
	parseTip403PolicyType,
	updateTip403Member,
} from '#lib/domain/tip403'

const account = Address.from('0x0000000000000000000000000000000000000001')

describe('TIP-403 policy helpers', () => {
	it('normalizes valid uint64 policy IDs and rejects invalid IDs', () => {
		expect(parseTip403PolicyId('0002')).toBe('2')
		expect(parseTip403PolicyId('18446744073709551615')).toBe(
			'18446744073709551615',
		)
		expect(parseTip403PolicyId('-1')).toBeUndefined()
		expect(parseTip403PolicyId('18446744073709551616')).toBeUndefined()
	})

	it('clamps route pagination to whole numbers in range', () => {
		expect([-1, 0, 1.5, 3].map(clampTip403Page)).toEqual([1, 1, 1, 3])
		expect([-1, 5, 10.5, 1e9].map(clampTip403Limit)).toEqual([5, 5, 10, 100])
	})

	it('validates policy request input', () => {
		const input = { policyId: '2', page: 1, limit: 10, query: '' }
		const parse = (overrides: Partial<typeof input>) =>
			fetchTip403PolicyInputSchema.safeParse({ ...input, ...overrides })

		expect(parse({}).data).toEqual(input)
		expect(parse({ policyId: '18446744073709551615' }).success).toBe(true)
		for (const policyId of ['', 'abc', '-1', '18446744073709551616'])
			expect(parse({ policyId }).success).toBe(false)
		expect(parse({ policyId: '9'.repeat(1_000) }).success).toBe(false)
		for (const page of [0, -1, 1.5, Number.NaN])
			expect(parse({ page }).success).toBe(false)
		expect(parse({ limit: 1e9 }).data?.limit).toBe(100)
		expect(parse({ limit: -1 }).data?.limit).toBe(5)
		expect(parse({ query: 'a'.repeat(100) }).success).toBe(true)
		expect(parse({ query: 'a'.repeat(101) }).success).toBe(false)
	})

	it('maps the registry policy enum, including compound policies', () => {
		expect(parseTip403PolicyType(0)).toBe('whitelist')
		expect(parseTip403PolicyType(1)).toBe('blacklist')
		expect(parseTip403PolicyType(2)).toBe('compound')
	})

	it('replays membership updates case-insensitively', () => {
		const members = new Map<string, typeof account>()
		updateTip403Member(members, account, true)
		updateTip403Member(members, account.toUpperCase() as typeof account, false)
		expect(members).toHaveLength(0)
	})
})
