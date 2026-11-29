import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { encodeFunctionData, parseAbi, zeroHash } from 'viem'
import { Addresses } from 'viem/tempo'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TxDecodedCalldata } from '#comps/TxDecodedCalldata'
import { Abis } from '#lib/abis'

const { lookup } = vi.hoisted(() => ({
	lookup: { signature: null as string | null },
}))
vi.mock('#lib/queries', () => ({
	useAutoloadAbi: () => ({ data: undefined }),
	useLookupSignature: () => ({ data: lookup.signature, isFetched: true }),
}))
vi.mock('#lib/hooks', () => ({
	useCopy: () => ({ copy: vi.fn(), notifying: false }),
}))

const address = '0x1111111111111111111111111111111111111111'
const data = encodeFunctionData({
	abi: parseAbi(['function transfer(address to, uint256 amount)']),
	functionName: 'transfer',
	args: [address, 1n],
})
const render = () =>
	renderToStaticMarkup(createElement(TxDecodedCalldata, { address, data }))

beforeEach(() => {
	lookup.signature = null
})

describe('decoded calldata', () => {
	it('decodes calldata with a looked-up signature', () => {
		lookup.signature = 'transfer(address,uint256)'
		const html = render()
		expect(html).toContain('transfer')
		expect(html).not.toContain(data)
	})

	it('decodes a configurable account threshold update without a signature lookup result', () => {
		const owners = (
			[
				address,
				'0x2222222222222222222222222222222222222222',
				'0x3333333333333333333333333333333333333333',
			] as const
		).map((owner) => ({ owner, weight: 1 }))
		const data = encodeFunctionData({
			abi: Abis.configurableAccount,
			functionName: 'updateConfig',
			args: [{ salt: zeroHash, version: 0n, threshold: 2, owners }, 3, owners],
		})
		expect(data.slice(0, 10)).toBe('0x64203645')
		const html = renderToStaticMarkup(
			createElement(TxDecodedCalldata, {
				address: Addresses.configurableAccount,
				data,
			}),
		)
		expect(html).toContain('updateConfig')
		expect(html).toContain('Copy threshold')
		expect(html).toContain('Copy weight')
	})

	it('shows raw calldata when the looked-up signature is malformed', () => {
		lookup.signature = 'transfer(address,uint256'
		expect(render).not.toThrow()
		expect(render()).toContain(data)
	})
})
