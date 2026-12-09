import { Handler, Kv } from 'accounts/server'
import { Base64, Bytes, Hex } from 'ox'
import type { KeyCoordinator } from './coordinator'

const challengePrefix = 'challenge:'
const credentialPrefix = 'credential:'
/** Matches the `Handler.webAuthn` default challenge TTL. */
const challengeTtl = 5 * 60

/** A `/login` or `/register` request holding the challenge it answers. */
type Ceremony = {
	key: string
	credential: string
	claim: string
}

type Coordinator = (key: string) => DurableObjectStub<KeyCoordinator>

/**
 * The key manager: `Handler.webAuthn` over Workers KV, with challenges and
 * credential IDs coordinated through `KeyCoordinator` so a credential's
 * response to a challenge is accepted once and a credential ID is
 * registered once.
 */
export function createHandler(env: Cloudflare.Env): {
	fetch: (request: Request) => Promise<Response>
} {
	const allowedOrigins = env.ALLOWED_ORIGINS.split(',')
		.map((origin) => origin.trim())
		.filter(Boolean)
	// One object per key, so requests for different keys don't queue on one
	// object. Stubs are bound to the request that creates them, so get one
	// per call.
	const coordinator: Coordinator = (key) =>
		env.KEY_COORDINATOR.get(env.KEY_COORDINATOR.idFromName(key))

	// State from before objects were named per key is moved out once per
	// isolate, before any login or registration is accepted.
	let drained: Promise<void> | undefined
	const drainLegacy = () => {
		drained ??= env.KEY_COORDINATOR.get(
			env.KEY_COORDINATOR.idFromName('default'),
		)
			.drainLegacy()
			.catch((error) => {
				drained = undefined
				throw error
			})
		return drained
	}

	const webAuthn = (ceremony?: Ceremony) =>
		Handler.webAuthn({
			kv: createKv(env.KEY_STORE, coordinator, ceremony),
			origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
			rpId: env.RP_ID,
			ttl: { challenge: challengeTtl },
		})
	const handler = webAuthn()

	// Answers rejected ceremonies with the same CORS headers as `handler`.
	const rejected = Handler.from()
	rejected.all('*', () =>
		Response.json({ error: 'Missing or expired challenge' }, { status: 400 }),
	)

	return {
		async fetch(request) {
			const answer = await getCeremonyAnswer(request)
			if (answer === undefined) return handler.fetch(request)
			if (answer === null) return rejected.fetch(request)

			await drainLegacy()

			// Claim the challenge before verifying, so concurrent requests
			// with the same response can't both pass.
			const key = `${challengePrefix}${answer.challenge}`
			const claim = await coordinator(key).claim(key, answer.credential)
			if (!claim) return rejected.fetch(request)
			try {
				const response = await webAuthn({
					key,
					credential: answer.credential,
					claim,
				}).fetch(request)
				// On success the handler deletes (consumes) the challenge.
				if (!response.ok) await coordinator(key).release(key, claim)
				return response
			} catch (error) {
				await coordinator(key).release(key, claim)
				throw error
			}
		},
	}
}

/**
 * Workers KV for credentials and sessions, with challenges kept in
 * `KeyCoordinator` and credential creation claimed there first. Deleting a
 * challenge uses it for `ceremony`.
 */
export function createKv(
	namespace: KVNamespace,
	coordinator: Coordinator,
	ceremony?: Ceremony,
): Kv.Kv {
	const kv = Kv.cloudflare(namespace)
	return Kv.from({
		async get(key) {
			if (!key.startsWith(challengePrefix)) return kv.get(key)
			const value = await coordinator(key).read(key)
			return value === undefined ? undefined : JSON.parse(value)
		},
		async set(key, value, options) {
			if (!key.startsWith(challengePrefix)) return kv.set(key, value, options)
			const armed = await coordinator(key).arm(
				key,
				JSON.stringify(value),
				options?.ttl ?? challengeTtl,
			)
			if (!armed) throw new Error('Challenge in use')
		},
		async delete(key) {
			if (key.startsWith(challengePrefix)) {
				if (ceremony?.key !== key)
					throw new Error('Challenge deleted outside its ceremony')
				return coordinator(key).consume(
					key,
					ceremony.credential,
					ceremony.claim,
				)
			}
			await kv.delete(key)
			if (key.startsWith(credentialPrefix))
				await coordinator(key).forgetCredential(key)
		},
		async create(key, value, options) {
			// Credentials registered before `KeyCoordinator` only live in KV.
			if ((await kv.get(key)) !== undefined) return false
			const claim = await coordinator(key).claimCredential(key)
			if (!claim) return false
			try {
				await kv.set(key, value, options)
			} catch (error) {
				await coordinator(key).releaseCredential(key, claim)
				throw error
			}
			// If confirming fails, the claim lapses and the next claim finds
			// the credential in KV.
			await coordinator(key)
				.confirmCredential(key, claim)
				.catch(() => {})
			return true
		},
	})
}

/**
 * The challenge a `/login` or `/register` request answers and the
 * credential answering it, read the same way `Handler.webAuthn` reads them.
 * `undefined` for other requests, `null` when the body has no readable
 * challenge or credential.
 */
async function getCeremonyAnswer(
	request: Request,
): Promise<{ challenge: Hex.Hex; credential: string } | null | undefined> {
	if (request.method !== 'POST') return undefined
	const { pathname } = new URL(request.url)
	if (pathname !== '/login' && pathname !== '/register') return undefined
	try {
		const body = (await request.clone().json()) as {
			id?: unknown
			clientDataJSON?: string
			metadata?: { clientDataJSON?: string }
		}
		const clientDataJSON =
			pathname === '/login'
				? body.metadata?.clientDataJSON
				: body.clientDataJSON &&
					Bytes.toString(Base64.toBytes(body.clientDataJSON))
		if (typeof clientDataJSON !== 'string') return null
		if (typeof body.id !== 'string' || !body.id) return null
		const { challenge } = JSON.parse(clientDataJSON) as { challenge?: unknown }
		if (typeof challenge !== 'string' || !challenge) return null
		return {
			challenge: Hex.fromBytes(Base64.toBytes(challenge)),
			credential: body.id,
		}
	} catch {
		return null
	}
}
