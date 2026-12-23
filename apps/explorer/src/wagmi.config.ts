import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequest, getRequestHeader } from '@tanstack/react-start/server'
import { createClient, createPublicClient, type Transport } from 'viem'
import { tempoLocalnet } from 'viem/chains'
import { tempoActions } from 'viem/tempo'
import { loadBalance, rateLimit } from '@tempo/rpc-utils'
import {
	connectedTempoDevnet,
	tempoMainnet,
	tempoNextfork,
	tempoTestnet,
} from './lib/chains'
import { getApiUrl, getTempoEnv } from './lib/env'
import { getExplorerRpcBackend } from './lib/server/network'
import {
	cookieStorage,
	cookieToInitialState,
	createConfig,
	createStorage,
	http,
	serialize,
} from 'wagmi'
import { tempoWallet } from 'wagmi/connectors'

export type WagmiConfig = ReturnType<typeof getWagmiConfig>
let wagmiConfigSingleton: ReturnType<typeof createConfig> | null = null
// On the server, each incoming request gets its own view of the config, with
// its own RPC clients and state:
// - viem batches and dedupes in-flight RPC calls in module-global caches keyed
//   by client and URL, so a client shared across requests lets one request
//   await a promise settled by another request's fetch, which the Workers
//   runtime cancels as hung.
// - `WagmiProvider` writes the request's cookie state to the config while
//   rendering, so that state must not outlive the request.
// The underlying config (chains, connectors) stays one per isolate: building it
// sets up the wallet connector, which registers itself in a module-global set.
const serverWagmiConfigs = new WeakMap<
	Request,
	ReturnType<typeof createConfig>
>()

const chains = {
	mainnet: tempoMainnet,
	testnet: tempoTestnet,
	devnet: connectedTempoDevnet,
	nextfork: tempoNextfork,
}

export const getTempoChain = createIsomorphicFn()
	.client(() => chains[getTempoEnv()])
	.server(() => chains[getTempoEnv()])

function rpcHttp(
	url: string | undefined,
	options: { headers?: Record<string, string> | undefined; timeout: number },
) {
	return http(url, {
		batch: { batchSize: 50 },
		fetchOptions: { headers: options.headers, redirect: 'manual' },
		timeout: options.timeout,
	})
}

const getTempoTransport = createIsomorphicFn()
	.client(() => {
		// Credentials stay in the Worker's same-origin RPC endpoint.
		return loadBalance([
			rateLimit(
				rpcHttp(getApiUrl('/api/rpc').toString(), { timeout: 15_000 }),
				{
					requestsPerSecond: 20,
				},
			),
		])
	})
	.server(() => {
		const target = getExplorerRpcBackend(
			import.meta.env.VITE_TEMPO_ENV,
			process.env.RPC_AUTH,
		)
		return withOwnBatch(
			rpcHttp(target.url, { headers: target.headers, timeout: 15_000 }),
		)
	})

/**
 * viem queues batched calls by URL and the call's AbortSignal, across every
 * client in the isolate. Giving each client its own signal keeps a request's
 * calls in batches that request's own fetch sends.
 */
function withOwnBatch(transport: Transport): Transport {
	return (config) => {
		const value = transport(config)
		const signal = new AbortController().signal
		return {
			...value,
			request: (args, options) =>
				value.request(args, { ...options, signal: options?.signal ?? signal }),
		} as ReturnType<Transport>
	}
}

const getCurrentRequest = createIsomorphicFn()
	.client((): Request | undefined => undefined)
	.server((): Request | undefined => {
		try {
			return getRequest()
		} catch {
			return undefined
		}
	})

export function getWagmiConfig() {
	if (typeof window === 'undefined') {
		const request = getCurrentRequest()
		const cached = request && serverWagmiConfigs.get(request)
		if (cached) return cached
		const config = createRequestConfig(getSharedWagmiConfig())
		if (request) serverWagmiConfigs.set(request, config)
		return config
	}
	return getSharedWagmiConfig()
}

function getSharedWagmiConfig() {
	if (wagmiConfigSingleton) return wagmiConfigSingleton
	wagmiConfigSingleton = createWagmiConfig()
	return wagmiConfigSingleton
}

/**
 * A view of `config` with its own state and its own memoized viem clients (as
 * wagmi's `createConfig` does), leaving everything else shared. Its chain is
 * always the deployment's: server reads go to one network, whichever chain the
 * visitor's wallet was last on.
 */
function createRequestConfig(
	config: ReturnType<typeof createConfig>,
): ReturnType<typeof createConfig> {
	const clients = new Map<number, ReturnType<typeof createClient>>()
	const view = Object.create(config) as ReturnType<typeof createConfig>
	type State = typeof config.state
	const initialState: State = {
		chainId: config.chains[0].id,
		connections: new Map(),
		current: null,
		status: 'disconnected',
	}
	let state = initialState
	Object.defineProperty(view, 'state', { get: () => state })
	view.setState = ((value: State | ((state: State) => State)) => {
		const next = typeof value === 'function' ? value(state) : value
		// Like wagmi, fall back to the initial state when fields are missing.
		const isComplete =
			typeof next === 'object' &&
			Object.keys(initialState).every((key) => key in next)
		state = isComplete
			? { ...next, chainId: initialState.chainId }
			: initialState
	}) as never
	view.getClient = ((parameters: { chainId?: number | undefined } = {}) => {
		const chainId = parameters.chainId ?? state.chainId
		const chain = config.chains.find((x) => x.id === chainId)
		if (!chain) return config.getClient(parameters as never)
		let client = clients.get(chain.id)
		if (!client) {
			client = createClient({
				batch: { multicall: true },
				chain,
				transport:
					chain.id === tempoLocalnet.id
						? http(undefined, { batch: true })
						: getTempoTransport(),
			})
			clients.set(chain.id, client)
		}
		return client
	}) as never
	return view
}

function createWagmiConfig(): ReturnType<typeof createConfig> {
	const chain = getTempoChain()
	const transport = getTempoTransport()

	return createConfig({
		ssr: true,
		multiInjectedProviderDiscovery: true,
		chains: [chain, tempoLocalnet],
		connectors: [tempoWallet()],
		storage: createStorage({ storage: cookieStorage }),
		transports: {
			[chain.id]: transport,
			[tempoLocalnet.id]: http(undefined, { batch: true }),
		} as never,
	})
}

// The root route's loader runs again on every preload (links preload as they
// scroll into view), so read the cookie where it already is instead of
// calling a server function: the request header on the server and
// document.cookie in the browser.
const getWagmiCookie = createIsomorphicFn()
	.server(() => getRequestHeader('cookie'))
	.client(() => document.cookie)

export function getWagmiState() {
	const initialState = cookieToInitialState(getWagmiConfig(), getWagmiCookie())
	return serialize(initialState || {})
}

// Batched HTTP client for bulk RPC operations
export function getBatchedClient() {
	const chain = getTempoChain()
	const transport = getTempoTransport()

	return createPublicClient({ chain, transport }).extend(tempoActions())
}

declare module 'wagmi' {
	interface Register {
		config: ReturnType<typeof getWagmiConfig>
	}
}
