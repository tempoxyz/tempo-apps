import { Handler, Kv } from 'accounts/server'
import { Base64, Bytes, Hex } from 'ox'
import { claimTtl, type KeyCoordinator } from './coordinator'

const challengePrefix = 'challenge:'
const credentialPrefix = 'credential:'
/** Matches the `Handler.webAuthn` default challenge TTL. */
const challengeTtl = 5 * 60
/**
 * Longest credential ID accepted: WebAuthn caps an ID at 1023 bytes, 1364
 * characters in base64url. Longer IDs are rejected before any work on them.
 */
const maxCredentialIdLength = 1364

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
export function createHandler(
	env: Cloudflare.Env,
	options: createKv.Options = {},
): {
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

	// State from before objects were named per key is moved out before any
	// login or registration is accepted. Only the finished drain is shared
	// across requests: a request's RPC is tied to that request, so each one
	// drains until it sees it done. Draining again is harmless.
	let drained = false
	const drainLegacy = async () => {
		while (!drained) drained = await coordinator('default').drainLegacy()
	}

	const webAuthn = (ceremony?: Ceremony) =>
		Handler.webAuthn({
			kv: createKv(env.KEY_STORE, coordinator, ceremony, options),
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
			// The router decodes paths, so `/%72egister` would reach
			// `/register` without being read as a ceremony here. The key
			// manager has no encoded paths: reject them.
			if (new URL(request.url).pathname.includes('%'))
				return rejected.fetch(request)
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
	options: createKv.Options = {},
): Kv.Kv {
	const { writeTimeout = (claimTtl * 1_000) / 2 } = options
	const kv = Kv.cloudflare(namespace)
	// The credential this ceremony registered, kept only once its challenge
	// is used.
	let registered: string | undefined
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
				const consumed = await coordinator(key).consume(
					key,
					ceremony.credential,
					ceremony.claim,
				)
				if (consumed) return
				// The challenge claim lapsed before it was used: the request
				// fails, and a registration's credential goes with it.
				if (registered) {
					await kv.delete(registered)
					await coordinator(registered).forgetCredential(registered)
				}
				throw new Error('Missing or expired challenge')
			}
			await kv.delete(key)
			if (key.startsWith(credentialPrefix))
				await coordinator(key).forgetCredential(key)
		},
		async create(key, value, options) {
			// Only a registration holding its challenge may write a credential.
			if (!ceremony) throw new Error('Credential created outside a ceremony')
			// Credentials registered before `KeyCoordinator` only live in KV.
			if ((await kv.get(key)) !== undefined) return false
			const claim = await coordinator(key).claimCredential(key)
			if (!claim) return false
			// KV has no compare-and-set, so the write is fenced by time: it
			// must finish well inside the claim, or the registration fails
			// and the claim lapses (the next claim finds a late write in KV).
			let timer: ReturnType<typeof setTimeout> | undefined
			const write = kv.set(key, value, options)
			const written = await Promise.race([
				write.then(() => true),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), writeTimeout)
				}),
			])
				.catch(async (error) => {
					await coordinator(key).releaseCredential(key, claim)
					throw error
				})
				.finally(() => clearTimeout(timer))
			// A late write may still land: keep the claim until it lapses.
			if (!written) {
				write.catch(() => {})
				throw new Error('Credential write timed out')
			}
			// Registered only while the claim still holds it. If confirming
			// fails, the claim lapses and the next claim finds the credential
			// in KV.
			const confirmed = await coordinator(key)
				.confirmCredential(key, claim)
				.catch(() => true)
			if (confirmed) registered = key
			return confirmed
		},
	})
}

export declare namespace createKv {
	type Options = {
		/**
		 * Longest a credential write may take, in milliseconds. Half the claim
		 * by default, so a write that finishes lands while its claim holds.
		 * @internal — test override.
		 */
		writeTimeout?: number | undefined
	}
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
		if (body.id.length > maxCredentialIdLength) return null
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
