import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { app } from '#index.tsx'
import { staticChains } from '#wagmi.config.ts'

/** A container that answers only when `respond` is called. */
function createSlowContainer() {
	const request = Promise.withResolvers<void>()
	const response = Promise.withResolvers<Response>()
	return {
		requested: request.promise,
		respond: response.resolve,
		env: {
			...env,
			VERIFICATION_CONTAINER: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: () => {
						request.resolve()
						return response.promise
					},
				}),
			},
		} as unknown as typeof env,
	}
}

describe('request timeouts', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		vi.stubGlobal('fetch', async () =>
			Response.json({ jsonrpc: '2.0', id: 1, result: '0x6000' }),
		)
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
	})

	const verifyVyper = (testEnv: typeof env) =>
		app.request(
			'/verify/vyper',
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					address: '0x1111111111111111111111111111111111111111',
					chain: staticChains[0].id,
					files: { 'vault.vy': '# @version ^0.3.10' },
					contractPath: 'vault.vy',
					contractName: 'Vault',
					compilerVersion: '0.3.10',
				}),
			},
			testEnv,
		)

	it('lets a legacy verification run past the default timeout', async () => {
		const container = createSlowContainer()
		const pending = verifyVyper(container.env)
		await container.requested

		await vi.advanceTimersByTimeAsync(299_000)
		container.respond(new Response('slow compile', { status: 500 }))

		const response = await pending
		expect(await response.json()).toMatchObject({
			customCode: 'compilation_failed',
			message: 'slow compile',
		})
	})

	it('stops a legacy verification after 5 minutes', async () => {
		const container = createSlowContainer()
		const pending = verifyVyper(container.env)
		await container.requested

		await vi.advanceTimersByTimeAsync(300_000)

		const response = await pending
		expect(response.status).toBe(504)
		expect(await response.text()).toBe('Gateway Timeout')
	})

	it('stops other routes after 30 seconds', async () => {
		const container = createSlowContainer()
		const pending = app.request('/ping-container', undefined, container.env)
		await container.requested

		await vi.advanceTimersByTimeAsync(30_000)

		const response = await pending
		expect(response.status).toBe(504)
		expect(await response.text()).toBe('Gateway Timeout')
	})
})
