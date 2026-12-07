import { describe, expect, it } from 'vitest'
import { isTip20Address } from '#lib/domain/tip20'

describe('isTip20Address', () => {
	it('accepts addresses in the TIP-20 range', () => {
		expect(isTip20Address('0x20c0000000000000000000000000000000000000')).toBe(
			true,
		)
		expect(isTip20Address('0x20C0000000000000000000006a37DA5C996874BE')).toBe(
			true,
		)
	})

	it('rejects addresses that only share the leading bytes', () => {
		expect(isTip20Address('0x20c0000000000000000000010000000000000000')).toBe(
			false,
		)
		expect(isTip20Address('0x20c000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(
			false,
		)
	})

	it('rejects strings that are not full addresses', () => {
		expect(isTip20Address('0x20c000000')).toBe(false)
		expect(isTip20Address('0x20c00000000000000000000000000000000000000')).toBe(
			false,
		)
	})
})
