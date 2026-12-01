import { tempoDevnet as tempoDevnet_, tempo, tempoModerato } from 'viem/chains'
import { alphausd, pathusd } from 'viem/tokens'
import { DEVNET_RPC_HOST } from './network'

export const tempoMainnet = tempo.extend({
	feeToken: pathusd.addresses[tempo.id],
})

export const tempoTestnet = tempoModerato.extend({
	feeToken: alphausd.addresses[tempoModerato.id],
})

const devnetChain = {
	...tempoDevnet_,
	rpcUrls: {
		default: {
			http: [`https://${DEVNET_RPC_HOST}`],
			webSocket: [`wss://${DEVNET_RPC_HOST}`],
		},
	},
}

export const tempoDevnet = tempoDevnet_.extend({
	feeToken: '0x20c0000000000000000000000000000000000002',
	rpcUrls: devnetChain.rpcUrls,
})

/**
 * Omit the public WebSocket when the build points at another devnet's RPC
 * (`VITE_DEVNET_RPC_OVERRIDDEN`), so the head is polled through `/api/rpc`.
 */
export const connectedTempoDevnet =
	import.meta.env.VITE_DEVNET_RPC_OVERRIDDEN === 'true'
		? {
				...devnetChain,
				rpcUrls: { default: { http: devnetChain.rpcUrls.default.http } },
			}
		: devnetChain

export const tempoNextfork = tempoDevnet_.extend({
	feeToken: '0x20c0000000000000000000000000000000000002',
	rpcUrls: {
		default: {
			http: ['https://rpc-nextfork.devnet.tempoxyz.net'],
		},
	},
})
