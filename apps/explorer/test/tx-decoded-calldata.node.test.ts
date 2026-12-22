import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
	encodeFunctionData,
	parseAbi,
	toFunctionSelector,
	zeroHash,
} from 'viem'
import type { Abi } from 'viem'
import { Addresses } from 'viem/tempo'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TxDecodedCalldata } from '#comps/TxDecodedCalldata'
import { Abis } from '#lib/abis'

const { lookup } = vi.hoisted(() => ({
	lookup: {
		abi: undefined as Abi | undefined,
		fetchStatus: 'idle' as 'fetching' | 'idle' | 'paused',
		hasWaited: false,
		isSignatureFetched: true,
		signature: null as string | null,
	},
}))
vi.mock('#lib/queries', () => ({
	useAutoloadAbi: () => ({
		data: lookup.abi,
		fetchStatus: lookup.fetchStatus,
		isPending: lookup.abi === undefined,
	}),
	useLookupSignature: () => ({
		data: lookup.signature,
		isFetched: lookup.isSignatureFetched,
	}),
}))
vi.mock('#lib/hooks', () => ({
	useCopy: () => ({ copy: vi.fn(), notifying: false }),
	useElapsed: () => lookup.hasWaited,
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
	lookup.abi = undefined
	lookup.fetchStatus = 'idle'
	lookup.hasWaited = false
	lookup.isSignatureFetched = true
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

	it('prefers the verified ABI over a looked-up signature with more inputs', () => {
		// Shares the 0xa9059cbb selector with transfer(address,uint256).
		lookup.abi = parseAbi(['function many_msg_babbage(bytes1 value)'])
		lookup.signature = 'transfer(address,uint256)'
		const html = render()
		expect(html).toContain('many_msg_babbage')
		expect(html).not.toContain('transfer')
	})

	it('prefers a built-in function without inputs over a looked-up signature', () => {
		const signature = 'collide52005748(address,uint256)'
		expect(toFunctionSelector(signature)).toBe(toFunctionSelector('pause()'))
		lookup.signature = signature
		const html = renderToStaticMarkup(
			createElement(TxDecodedCalldata, {
				address: Addresses.pathUsd,
				data: encodeFunctionData({
					abi: parseAbi([`function ${signature}`]),
					args: [address, 1n],
				}),
			}),
		)
		expect(html).toContain('pause')
		expect(html).not.toContain('collide52005748')
	})

	it('uses the looked-up signature when the ABI was inferred from bytecode', () => {
		lookup.abi = [
			{
				...parseAbi(['function inferred(address a, uint256 b, uint256 c)'])[0],
				selector: '0xa9059cbb',
			},
		] as unknown as Abi
		lookup.signature = 'transfer(address,uint256)'
		const html = render()
		expect(html).toContain('transfer')
		expect(html).not.toContain('inferred')
	})

	it('shows an inferred function when no signature is found', () => {
		lookup.abi = [
			{
				...parseAbi(['function transfer(address to, uint256 amount)'])[0],
				selector: '0xa9059cbb',
			},
		] as unknown as Abi
		expect(render()).toContain('transfer')
	})

	it('shows raw calldata until the contract ABI has loaded', () => {
		lookup.fetchStatus = 'fetching'
		lookup.signature = 'transfer(address,uint256)'
		const html = render()
		expect(html).toContain(data)
		expect(html).not.toContain('transfer')
	})

	it('uses the looked-up signature when the contract ABI takes too long', () => {
		lookup.fetchStatus = 'fetching'
		lookup.hasWaited = true
		lookup.signature = 'transfer(address,uint256)'
		const html = render()
		expect(html).toContain('transfer')
		expect(html).not.toContain(data)
	})

	it('shows raw calldata while the contract ABI lookup is paused', () => {
		lookup.fetchStatus = 'paused'
		lookup.hasWaited = true
		lookup.signature = 'transfer(address,uint256)'
		const html = render()
		expect(html).toContain(data)
		expect(html).not.toContain('transfer')
	})

	it('decodes a built-in function while both lookups are paused', () => {
		lookup.fetchStatus = 'paused'
		lookup.isSignatureFetched = false
		const html = renderToStaticMarkup(
			createElement(TxDecodedCalldata, { address: Addresses.pathUsd, data }),
		)
		expect(html).toContain('transfer')
		expect(html).not.toContain(data)
	})
})
