import type { Address } from 'ox'
import { describe, expect, it } from 'vitest'
import { detectProxy, getMinimalProxyImplementation } from '#lib/domain/proxy'

const proxy = '0x1111111111111111111111111111111111111111' as Address.Address
const trusted = '0x2222222222222222222222222222222222222222'
const minimalCode =
	`0x363d3d373d3d3d363d73${trusted.slice(2)}5af43d82803e903d91602b57fd5bf3` as const
const eip1967Slot =
	'0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'

function client(opts: {
	code?: `0x${string}`
	slots?: Record<string, `0x${string}`>
	implementation?: string
}) {
	return {
		getCode: async () => opts.code,
		getStorageAt: async ({ slot }: { slot: `0x${string}` }) =>
			opts.slots?.[slot] ??
			'0x0000000000000000000000000000000000000000000000000000000000000000',
		readContract: async () => {
			if (!opts.implementation) throw new Error('no implementation()')
			return opts.implementation
		},
	}
}

describe('detectProxy', () => {
	it('verifies an exact ERC-1167 runtime', async () => {
		const info = await detectProxy(client({ code: minimalCode }), proxy)
		expect(info).toEqual({
			isProxy: true,
			type: 'EIP-1167',
			implementationAddress: trusted,
			delegationVerified: true,
		})
	})

	it('does not verify an EIP-1967 slot the contract wrote itself', async () => {
		const info = await detectProxy(
			client({
				code: '0x6080604052',
				slots: { [eip1967Slot]: `0x${'0'.repeat(24)}${trusted.slice(2)}` },
			}),
			proxy,
		)
		expect(info.isProxy).toBe(true)
		expect(info.type).toBe('EIP-1967')
		expect(info.delegationVerified).toBe(false)
	})

	it('does not verify a legacy implementation() return value', async () => {
		const info = await detectProxy(
			client({ code: '0x6080604052', implementation: trusted }),
			proxy,
		)
		expect(info.type).toBe('Legacy')
		expect(info.delegationVerified).toBe(false)
	})

	it('reports plain contracts as not proxies', async () => {
		const info = await detectProxy(client({ code: '0x6080604052' }), proxy)
		expect(info).toEqual({ isProxy: false, delegationVerified: false })
	})
})

describe('getMinimalProxyImplementation', () => {
	it('rejects code that only contains the minimal proxy bytes', () => {
		expect(getMinimalProxyImplementation(`${minimalCode}00`)).toBeUndefined()
		expect(getMinimalProxyImplementation('0x')).toBeUndefined()
	})
})
