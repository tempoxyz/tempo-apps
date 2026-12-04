import { describe, expect, it } from 'vitest'
import { getRetiredToken } from '#lib/domain/retired-tokens'

const machusd = '0x20c0000000000000000000006637932dE5413804'
const mach = '0x20c000000000000000000000f37de3740ADec032'

describe('getRetiredToken', () => {
	it('returns MACH for mainnet MACHUSD in any case', () => {
		expect(getRetiredToken(4217, machusd)?.replacement).toBe(mach)
		expect(
			getRetiredToken(4217, machusd.toUpperCase().replace('0X', '0x')),
		).toBeDefined()
	})

	it('ignores other chains and tokens', () => {
		expect(getRetiredToken(42431, machusd)).toBeUndefined()
		expect(getRetiredToken(4217, mach)).toBeUndefined()
	})
})
