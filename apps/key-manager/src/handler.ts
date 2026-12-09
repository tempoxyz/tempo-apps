import { Handler, Kv } from 'accounts/server'
import { Base64, Bytes, Hex } from 'ox'
import type { KeyCoordinator } from './coordinator'

const challengePrefix = 'challenge:'
const credentialPrefix = 'credential:'
/** Matches the `Handler.webAuthn` default challenge TTL. */
const challengeTtl = 5 * 60

/**
 * The key manager: `Handler.webAuthn` over Workers KV, with challenges and
 * credential IDs coordinated through `KeyCoordinator` so a login challenge
 * is accepted once and a credential ID is registered once.
 */
export function createHandler(env: Cloudflare.Env): {
	fetch: (request: Request) => Promise<Response>
} {
	const allowedOrigins = env.ALLOWED_ORIGINS.split(',')
		.map((origin) => origin.trim())
		.filter(Boolean)
	// Stubs are bound to the request that creates them, so get one per call.
	const coordinator = () =>
		env.KEY_COORDINATOR.get(env.KEY_COORDINATOR.idFromName('default'))

	const handler = Handler.webAuthn({
		kv: createKv(env.KEY_STORE, coordinator),
		origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
		rpId: env.RP_ID,
		ttl: { challenge: challengeTtl },
	})

	return {
		async fetch(request) {
			const ceremony = await getCeremonyChallenge(request)
			if (ceremony === undefined) return handler.fetch(request)
			if (ceremony === null) return invalidChallenge()

			// Claim the challenge before verifying, so concurrent requests
			// with the same response can't both pass.
			const key = `${challengePrefix}${ceremony}`
			if (!(await coordinator().claim(key))) return invalidChallenge()
			try {
				const response = await handler.fetch(request)
				// On success the handler deletes (consumes) the challenge.
				if (!response.ok) await coordinator().release(key)
				return response
			} catch (error) {
				await coordinator().release(key)
				throw error
			}
		},
	}
}

/**
 * Workers KV for credentials and sessions, with challenges kept in
 * `KeyCoordinator` and credential creation claimed there first.
 */
export function createKv(
	namespace: KVNamespace,
	coordinator: () => DurableObjectStub<KeyCoordinator>,
): Kv.Kv {
	const kv = Kv.cloudflare(namespace)
	return Kv.from({
		async get(key) {
			if (!key.startsWith(challengePrefix)) return kv.get(key)
			const value = await coordinator().read(key)
			return value === undefined ? undefined : JSON.parse(value)
		},
		async set(key, value, options) {
			if (!key.startsWith(challengePrefix)) return kv.set(key, value, options)
			const armed = await coordinator().arm(
				key,
				JSON.stringify(value),
				options?.ttl ?? challengeTtl,
			)
			if (!armed) throw new Error('Challenge already used')
		},
		async delete(key) {
			if (key.startsWith(challengePrefix)) return coordinator().consume(key)
			await kv.delete(key)
			if (key.startsWith(credentialPrefix))
				await coordinator().releaseCredential(key)
		},
		async create(key, value, options) {
			// Credentials registered before `KeyCoordinator` only live in KV.
			if ((await kv.get(key)) !== undefined) return false
			if (!(await coordinator().claimCredential(key))) return false
			try {
				await kv.set(key, value, options)
			} catch (error) {
				await coordinator().releaseCredential(key)
				throw error
			}
			return true
		},
	})
}

/**
 * The challenge a `/login` or `/register` request answers, read the same
 * way `Handler.webAuthn` reads it. `undefined` for other requests, `null`
 * when the body has no readable challenge.
 */
async function getCeremonyChallenge(
	request: Request,
): Promise<Hex.Hex | null | undefined> {
	if (request.method !== 'POST') return undefined
	const { pathname } = new URL(request.url)
	if (pathname !== '/login' && pathname !== '/register') return undefined
	try {
		const body = (await request.clone().json()) as {
			clientDataJSON?: string
			metadata?: { clientDataJSON?: string }
		}
		const clientDataJSON =
			pathname === '/login'
				? body.metadata?.clientDataJSON
				: body.clientDataJSON &&
					Bytes.toString(Base64.toBytes(body.clientDataJSON))
		if (typeof clientDataJSON !== 'string') return null
		const { challenge } = JSON.parse(clientDataJSON) as { challenge?: unknown }
		if (typeof challenge !== 'string' || !challenge) return null
		return Hex.fromBytes(Base64.toBytes(challenge))
	} catch {
		return null
	}
}

function invalidChallenge(): Response {
	return Response.json(
		{ error: 'Missing or expired challenge' },
		{ status: 400 },
	)
}
