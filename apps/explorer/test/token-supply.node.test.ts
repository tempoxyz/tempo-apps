import { describe, expect, it } from 'vitest'
import { formatTokenSupply } from '#lib/domain/token-supply'

describe('formatTokenSupply', () => {
	it('scales raw supply by the token decimals', () => {
		expect(formatTokenSupply('27819064346309', 6)).toBe('27,819,064')
		expect(formatTokenSupply('123456789', 8)).toBe('1')
		expect(formatTokenSupply('1234', 0)).toBe('1,234')
	})
	it('rounds to zero decimal places, including half tokens and carries', () => {
		expect(formatTokenSupply('1499999', 6)).toBe('1')
		expect(formatTokenSupply('1500000', 6)).toBe('2')
		expect(formatTokenSupply('999999999', 6)).toBe('1,000')
	})
	it('distinguishes zero from unavailable supply', () => {
		expect(formatTokenSupply('0', 6)).toBe('0')
		expect(formatTokenSupply(undefined, 6)).toBe('Unavailable')
	})
	it('preserves large whole-token amounts without floating-point precision loss', () => {
		expect(formatTokenSupply('123456789012345678901234567890', 6)).toBe(
			'123,456,789,012,345,678,901,235',
		)
		expect(formatTokenSupply('1', 18)).toBe('0')
	})
})
