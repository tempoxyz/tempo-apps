import { describe, expect, it } from 'vitest'

import { clientKey } from '#lib/client-key.ts'

function request(headers: Record<string, string> = {}) {
	return new Request('https://contracts.tempo.xyz/health', { headers })
}

describe('clientKey', () => {
	it('keys ipv4 clients by address', () => {
		expect(clientKey(request({ 'cf-connecting-ip': '203.0.113.7' }))).toBe(
			'203.0.113.7',
		)
	})

	it('buckets ipv6 clients by /64 prefix', () => {
		expect(
			[
				'2001:db8:abcd:12::1',
				'2001:db8:abcd:12:ffff:ffff:ffff:ffff',
				'2001:0db8:abcd:0012::1',
			].map((ip) => clientKey(request({ 'cf-connecting-ip': ip }))),
		).toEqual(['2001:db8:abcd:12', '2001:db8:abcd:12', '2001:db8:abcd:12'])
	})

	it('keys hex ipv4-mapped clients by full address', () => {
		expect(
			['::ffff:cb00:7107', '::FFFF:cb00:7108'].map((ip) =>
				clientKey(request({ 'cf-connecting-ip': ip })),
			),
		).toEqual(['::ffff:cb00:7107', '::ffff:cb00:7108'])
	})

	it('ignores X-Real-IP and X-Forwarded-For', () => {
		expect(
			clientKey(
				request({
					'cf-connecting-ip': '203.0.113.7',
					'x-real-ip': '198.51.100.1',
					'x-forwarded-for': '198.51.100.2',
				}),
			),
		).toBe('203.0.113.7')
	})

	it('falls back when CF-Connecting-IP is missing', () => {
		expect(clientKey(request({ 'x-real-ip': '198.51.100.1' }))).toBe(
			'unknown',
		)
	})
})
