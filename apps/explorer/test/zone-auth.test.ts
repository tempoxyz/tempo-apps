import { describe, expect, it } from 'vitest'
import {
	isZoneAuthorizationUsable,
	parseZoneAuthorizationToken,
	readZoneAuthorizationFragment,
} from '../src/lib/domain/zone-auth'
import { getZonePortalAddress, parseZoneId } from '../src/lib/domain/zones'

function hex(value: bigint, bytes: number) {
	return value.toString(16).padStart(bytes * 2, '0')
}

function token(zoneId: number, issuedAt: number, expiresAt: number) {
	return `0x${'ab'.repeat(65)}00${hex(BigInt(zoneId), 4)}${hex(4217n, 8)}${hex(BigInt(issuedAt), 8)}${hex(BigInt(expiresAt), 8)}`
}

describe('Zone authorization links', () => {
	it('parses the fixed token fields', () => {
		expect(parseZoneAuthorizationToken(token(7, 100, 200))).toMatchObject({
			zoneId: 7,
			chainId: 4217n,
			issuedAt: 100,
			expiresAt: 200,
		})
		expect(
			parseZoneAuthorizationToken(token(7, 100, 200).slice(2))?.token,
		).toBe(token(7, 100, 200))
	})

	it('rejects malformed tokens', () => {
		expect(parseZoneAuthorizationToken('')).toBeNull()
		expect(parseZoneAuthorizationToken('0xzz')).toBeNull()
		expect(parseZoneAuthorizationToken(`0x${'00'.repeat(29)}`)).toBeNull()
		expect(
			parseZoneAuthorizationToken(`0x${'ab'.repeat(65)}01${'00'.repeat(28)}`),
		).toBeNull()
	})

	it('accepts only short-lived tokens scoped to the zone', () => {
		const scoped = parseZoneAuthorizationToken(token(7, 100, 200))
		const unscoped = parseZoneAuthorizationToken(token(0, 100, 200))
		const hour = parseZoneAuthorizationToken(token(7, 100, 3700))
		const longer = parseZoneAuthorizationToken(token(7, 100, 3701))
		if (!scoped || !unscoped || !hour || !longer)
			throw new Error('expected tokens')
		expect(isZoneAuthorizationUsable(scoped, 7n, 150)).toBe(true)
		expect(isZoneAuthorizationUsable(scoped, 8n, 150)).toBe(false)
		expect(isZoneAuthorizationUsable(scoped, 7n, 200)).toBe(false)
		expect(isZoneAuthorizationUsable(unscoped, 7n, 150)).toBe(false)
		expect(isZoneAuthorizationUsable(hour, 7n, 150)).toBe(true)
		expect(isZoneAuthorizationUsable(longer, 7n, 150)).toBe(false)
	})

	it('reads the token from the URL fragment', () => {
		expect(readZoneAuthorizationFragment('#auth=0xabc')).toBe('0xabc')
		expect(readZoneAuthorizationFragment('#other=1')).toBeUndefined()
		expect(readZoneAuthorizationFragment('')).toBeUndefined()
	})

	it('maps zone IDs to portal addresses', () => {
		expect(getZonePortalAddress(1n)).toBe(
			'0x5ad0000000000000000000000000000000000001',
		)
		expect(getZonePortalAddress(0xffffffffn)).toBe(
			'0x5ad00000000000000000000000000000ffffffff',
		)
		expect(parseZoneId('7')).toBe(7n)
		expect(parseZoneId('0')).toBeUndefined()
		expect(parseZoneId('4294967296')).toBeUndefined()
		expect(parseZoneId('0x7')).toBeUndefined()
	})
})
