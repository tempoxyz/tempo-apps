import { getRequest } from '@tanstack/react-start/server'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { tempoLocalnet } from 'viem/chains'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type State, WagmiProvider } from 'wagmi'
import { getChainId, getConnection } from 'wagmi/actions'
import { getTempoChain, getWagmiConfig } from '#wagmi.config'

vi.mock('@tanstack/react-start/server', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tanstack/react-start/server')>()),
	getRequest: vi.fn(),
}))

const account = '0x0000000000000000000000000000000000000001'

function startRequest() {
	vi.mocked(getRequest).mockReturnValue(new Request('https://explorer.test/'))
	return getWagmiConfig()
}

/** Server-renders the provider, which writes `initialState` to the config. */
function render(
	config: ReturnType<typeof getWagmiConfig>,
	initialState: State,
) {
	renderToString(createElement(WagmiProvider, { config, initialState }, null))
}

const connector = { id: 'test', name: 'Test', type: 'test', uid: 'test' }
const localnetState: State = {
	chainId: tempoLocalnet.id,
	connections: new Map([
		[
			'test',
			{
				accounts: [account],
				chainId: tempoLocalnet.id,
				connector: connector as never,
			},
		],
	]),
	current: 'test',
	status: 'connected',
}

describe('server wagmi config', () => {
	beforeEach(() => {
		vi.stubEnv('VITE_TEMPO_ENV', 'testnet')
	})

	it('reuses one config within a request', () => {
		expect(startRequest()).toBe(getWagmiConfig())
	})

	it("keeps one request's rendered state out of other requests", () => {
		const concurrent = startRequest()
		const first = startRequest()
		render(first, localnetState)
		const later = startRequest()

		expect(getConnection(first).address).toBe(account)
		for (const config of [concurrent, later]) {
			expect(getChainId(config)).toBe(getTempoChain().id)
			expect(config.getClient().chain.id).toBe(getTempoChain().id)
			expect(config.state.connections.size).toBe(0)
			expect(config.state.current).toBeNull()
		}
	})

	it('stays on the deployment chain when a cookie names another chain', () => {
		const config = startRequest()
		render(config, localnetState)

		expect(getChainId(config)).toBe(getTempoChain().id)
		expect(config.getClient().chain.id).toBe(getTempoChain().id)
	})

	it('falls back to the initial state when cookie state is incomplete', () => {
		const config = startRequest()
		render(config, {} as never)

		expect(config.state).toEqual({
			chainId: getTempoChain().id,
			connections: new Map(),
			current: null,
			status: 'disconnected',
		})
	})
})
