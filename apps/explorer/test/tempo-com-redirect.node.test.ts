import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TempoAddress } from 'viem/tempo'
import server from '../src/index.server'

vi.mock('@sentry/cloudflare', () => ({
	withSentry: (_options: unknown, entry: unknown) => entry,
}))

const router = vi.hoisted(() => ({
	fetch: vi.fn((_request: Request) => new Response('handled by router')),
}))

vi.mock('@tanstack/react-start/server-entry', () => ({
	createServerEntry: (entry: unknown) => entry,
	default: router,
}))

const address = '0x20c0000000000000000000006a37da5c996874be'
const vault = '0x23d26636b00195204d25f85bb3ff692cd68dd7ce'
const hash = `0x${'aB12'.repeat(16)}`
const tempoAddress = TempoAddress.format(address)
const parsedAddress = TempoAddress.parse(tempoAddress).address

function fetchUrl(url: string) {
	return server.fetch(
		new Request(url),
		{} as Cloudflare.Env,
		{} as ExecutionContext,
	)
}

beforeEach(() => vi.clearAllMocks())

describe('explore.tempo.xyz', () => {
	it.each([
		['/', '/explorer/'],
		['/?plain', '/explorer/?plain='],
		[`/tx/${hash}`, `/explorer/tx/${hash}/`],
		[`/tx/${hash}?tab=trace`, `/explorer/tx/${hash}/?tab=trace`],
		[`/transaction/${hash}`, `/explorer/tx/${hash}/`],
		[`/${hash}`, `/explorer/tx/${hash}/`],
		[`/receipt/${hash}`, `/explorer/receipt/${hash}/`],
		[`/receipt/${hash}.pdf`, `/explorer/receipt/${hash}.pdf`],
		['/block/54000000', '/explorer/block/54000000/'],
		['/block/latest', '/explorer/block/latest/'],
		[`/block/${hash}`, `/explorer/block/${hash}/`],
		['/blocks/54000000', '/explorer/block/54000000/'],
		['/54000000/', '/explorer/block/54000000/'],
		['/block/countdown/99000000', '/explorer/block/countdown/99000000/'],
		['/blocks', '/explorer/blocks/'],
		['/blocks?from=5', '/explorer/blocks/?from=5'],
		['/project/aave', '/explorer/project/aave/'],
		[`/address/${address}`, `/explorer/address/${address}/`],
		[`/address/${address}/`, `/explorer/address/${address}/`],
		[`/${address}`, `/explorer/address/${address}/`],
		[`/address/${tempoAddress}`, `/explorer/address/${parsedAddress}/`],
		[
			`/address/${address}?tab=history&page=2`,
			`/explorer/address/${address}/?tab=activity&page=2`,
		],
		[
			`/address/${address}?tab=contract`,
			`/explorer/address/${address}/?tab=source`,
		],
		[`/address/${address}?tab=token`, `/explorer/address/${address}/`],
		[
			`/address/${address}?tab=constructor`,
			`/explorer/address/${address}/?tab=constructor`,
		],
		[
			`/address/${address}?tab=holders`,
			`/explorer/address/${address}/?tab=holders`,
		],
		[`/token/${address}`, `/explorer/address/${address}/`],
		[`/tokens/${address}`, `/explorer/address/${address}/`],
		[
			`/token/${address}?tab=interact`,
			`/explorer/address/${address}/?tab=interact`,
		],
		[
			`/token/${address}?a=${vault}`,
			`/explorer/address/${address}/?a=${vault}`,
		],
		[
			`/token/${address}?tab=transfers&a=${vault}`,
			`/explorer/address/${address}/?tab=transfers&a=${vault}`,
		],
		['/token/OUSD', '/explorer/token/OUSD/'],
		['/tokens', '/explorer/stablecoins/'],
		['/dex', '/explorer/markets/?venue=dex'],
		['/propamm?tab=trades', '/explorer/markets/?tab=trades&venue=propamm'],
		[`/dex/${address}/${vault}`, `/explorer/dex/${address}/${vault}/`],
		['/markets', '/explorer/markets/'],
		['/earn', '/explorer/vaults/?kind=earn'],
		[`/earn/${vault}`, `/explorer/vaults/${vault}/`],
		['/vaults', '/explorer/vaults/'],
		[`/vaults/${vault}`, `/explorer/vaults/${vault}/`],
		['/policy/2?q=0x1', '/explorer/policy/2/?q=0x1'],
		['/payments', '/explorer/payments/'],
		['/fee-amm', '/explorer/fee-amm/'],
		[
			`/simulate?to=${address}&data=0x`,
			`/explorer/simulate/?to=${address}&data=0x`,
		],
		['/search?q=54000000', '/explorer/block/54000000/'],
		['/search?q=%2354000000', '/explorer/block/54000000/'],
		[`/search?q=${address}`, `/explorer/address/${address}/`],
		[`/search?q=${hash}`, `/explorer/tx/${hash}/`],
		[`/search?q=${tempoAddress}`, `/explorer/address/${parsedAddress}/`],
		['/search', '/explorer/'],
		['/search?q=OUSD', '/explorer/'],
		[`/?q=${hash}`, `/explorer/tx/${hash}/`],
		['/demo/tx', '/explorer/'],
		['/unknown?x=1', '/explorer/'],
		[`/address/0x1234`, '/explorer/'],
	])('permanently redirects %s to tempo.com%s', async (from, to) => {
		const response = await fetchUrl(`https://explore.tempo.xyz${from}`)

		expect(response.status).toBe(308)
		expect(response.headers.get('Location')).toBe(`https://tempo.com${to}`)
		expect(router.fetch).not.toHaveBeenCalled()
	})

	it.each([
		'/llms.txt',
		'/llms-full.txt',
	])('sends %s to the explorer index', async (path) => {
		const response = await fetchUrl(`https://explore.tempo.xyz${path}`)

		expect(response.headers.get('Location')).toBe(
			'https://tempo.com/explorer.md',
		)
	})

	it.each([
		'explore.4217.tempo.xyz',
		'explore.mainnet.tempo.xyz',
		'explore.presto.tempo.xyz',
	])('sends %s to tempo.com in one hop', async (host) => {
		const response = await fetchUrl(`https://${host}/tx/${hash}`)

		expect(response.status).toBe(308)
		expect(response.headers.get('Location')).toBe(
			`https://tempo.com/explorer/tx/${hash}/`,
		)
	})

	it.each([
		'https://explore.tempo.xyz/api/search?q=OUSD',
		'https://explore.testnet.tempo.xyz/api/search?q=pathUSD',
		'https://explore.devnet.tempo.xyz/',
		`https://explore.devnet.tempo.xyz/tx/${hash}`,
	])('leaves %s to the router', async (url) => {
		const response = await fetchUrl(url)

		expect(response.status).toBe(200)
		expect(await response.text()).toBe('handled by router')
	})
})

describe('explore.testnet.tempo.xyz', () => {
	it.each([
		['/', '/explorer/?chain=testnet'],
		[`/tx/${hash}?tab=trace`, `/explorer/tx/${hash}/?chain=testnet&tab=trace`],
		[`/receipt/${hash}.pdf`, `/explorer/receipt/${hash}.pdf?chain=testnet`],
		['/54000000', '/explorer/block/54000000/?chain=testnet'],
		[
			`/address/${address}?tab=history`,
			`/explorer/address/${address}/?chain=testnet&tab=activity`,
		],
		[
			`/address/${address}?chain=mainnet`,
			`/explorer/address/${address}/?chain=testnet`,
		],
		[
			`/token/${address}?tab=contract`,
			`/explorer/address/${address}/?chain=testnet&tab=source`,
		],
		['/dex', '/explorer/markets/?chain=testnet&venue=dex'],
		['/earn', '/explorer/vaults/?chain=testnet&kind=earn'],
		[`/search?q=${hash}`, `/explorer/tx/${hash}/?chain=testnet`],
		['/search?q=pathUSD', '/explorer/?chain=testnet'],
		['/unknown?x=1', '/explorer/?chain=testnet'],
		['/llms.txt', '/explorer.md?chain=testnet'],
	])('permanently redirects %s to tempo.com%s', async (from, to) => {
		const response = await fetchUrl(`https://explore.testnet.tempo.xyz${from}`)

		expect(response.status).toBe(308)
		expect(response.headers.get('Location')).toBe(`https://tempo.com${to}`)
		expect(router.fetch).not.toHaveBeenCalled()
	})

	it.each([
		'explore.42431.tempo.xyz',
		'explore.moderato.tempo.xyz',
	])('sends %s to tempo.com in one hop', async (host) => {
		const response = await fetchUrl(`https://${host}/tx/${hash}`)

		expect(response.status).toBe(308)
		expect(response.headers.get('Location')).toBe(
			`https://tempo.com/explorer/tx/${hash}/?chain=testnet`,
		)
	})
})
