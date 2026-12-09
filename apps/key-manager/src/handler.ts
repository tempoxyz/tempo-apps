import { Handler, Kv } from 'accounts/server'
import { Base64, Bytes, Hex, PublicKey } from 'ox'
import { Authentication } from 'ox/webauthn'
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
/**
 * Largest request body read, in bytes. A ceremony's body is read here and
 * again by `Handler.webAuthn`, so this bounds what each request costs.
 */
export const maxBodyLength = 64 * 1024

/** The POST routes whose JSON body `Handler.webAuthn` reads. */
const bodyRoutes = new Set([
	'/register/options',
	'/register',
	'/login/options',
	'/login',
])
/** Longest registration name stored with its challenge, in characters. */
export const maxNameLength = 256
/** Longest registration user ID: WebAuthn caps `user.id` at 64 bytes. */
export const maxUserIdLength = 64

/** A `/login` or `/register` request holding the challenge it answers. */
type Ceremony = {
	key: string
	credential: string
	claim: string
}

/** A `/login` or `/register` request body, as far as it is read here. */
type CeremonyBody = {
	id?: unknown
	clientDataJSON?: string
	metadata?: { clientDataJSON?: string }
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
	const credentials = Kv.cloudflare(env.KEY_STORE)

	// Answers rejected requests with the same CORS headers as `handler`.
	const rejection = (error: string, status = 400) => {
		const rejected = Handler.from()
		rejected.all('*', () => Response.json({ error }, { status }))
		return rejected
	}
	const rejected = rejection('Missing or expired challenge')
	const tooLarge = rejection('Request body too large', 413)
	const invalidUser = rejection('Invalid name or userId')
	const unauthenticated = rejection('Authentication failed')

	return {
		async fetch(request) {
			// The router decodes paths, so `/%72egister` would reach
			// `/register` without being read as a ceremony here. The key
			// manager has no encoded paths: reject them.
			const { pathname } = new URL(request.url)
			if (pathname.includes('%')) return rejected.fetch(request)
			// Only the ceremony routes read a body; the rest are passed on
			// without reading it.
			if (request.method !== 'POST' || !bodyRoutes.has(pathname))
				return handler.fetch(request)

			const body = await readBody(request)
			if (body === undefined) return tooLarge.fetch(request)
			if (pathname === '/register/options' && !isValidUser(body))
				return invalidUser.fetch(request)
			if (pathname !== '/login' && pathname !== '/register')
				return handler.fetch(request)
			const answer = getCeremonyAnswer(pathname, body)
			if (!answer) return rejected.fetch(request)

			// A login is verified before its challenge is claimed, so a
			// request that can't sign in can't hold the challenge from one
			// that can. `Handler.webAuthn` verifies it again once claimed.
			if (
				pathname === '/login' &&
				!(await isAuthenticated(credentials, answer, body, {
					origin: allowedOrigins,
					rpId: env.RP_ID,
				}))
			)
				return unauthenticated.fetch(request)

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
 * Reads a POST body as JSON, once, without reading past `maxBodyLength`.
 * `undefined` when it is larger, `null` when it isn't JSON.
 */
async function readBody(request: Request): Promise<unknown> {
	const length = Number(request.headers.get('content-length'))
	if (length > maxBodyLength) return undefined
	const reader = request.clone().body?.getReader()
	if (!reader) return null
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > maxBodyLength) {
			// `clone()` tees the body: cancel both branches so the source
			// stops and neither cancel waits on the other.
			await Promise.all([reader.cancel(), request.body?.cancel()])
			return undefined
		}
		chunks.push(value)
	}
	try {
		return JSON.parse(Bytes.toString(Bytes.concat(...chunks)))
	} catch {
		return null
	}
}

/**
 * Whether a `/register/options` body's name and user ID are strings that
 * fit what is stored with its challenge.
 */
function isValidUser(body: unknown): boolean {
	if (typeof body !== 'object' || body === null) return true
	const { name, userId } = body as { name?: unknown; userId?: unknown }
	if (name !== undefined && typeof name !== 'string') return false
	if (userId !== undefined && typeof userId !== 'string') return false
	if (name !== undefined && name.length > maxNameLength) return false
	if (userId !== undefined && Bytes.fromString(userId).length > maxUserIdLength)
		return false
	return true
}

/**
 * The challenge a `/login` or `/register` body answers and the credential
 * answering it, read the same way `Handler.webAuthn` reads them. `null`
 * when the body has no readable challenge or credential.
 */
function getCeremonyAnswer(
	pathname: string,
	body: unknown,
): { challenge: Hex.Hex; credential: string } | null {
	try {
		const {
			id,
			clientDataJSON: registration,
			metadata,
		} = (body ?? {}) as CeremonyBody
		const clientDataJSON =
			pathname === '/login'
				? metadata?.clientDataJSON
				: registration && Bytes.toString(Base64.toBytes(registration))
		if (typeof clientDataJSON !== 'string') return null
		if (typeof id !== 'string' || !id) return null
		if (id.length > maxCredentialIdLength) return null
		const { challenge } = JSON.parse(clientDataJSON) as { challenge?: unknown }
		if (typeof challenge !== 'string' || !challenge) return null
		return {
			challenge: Hex.fromBytes(Base64.toBytes(challenge)),
			credential: id,
		}
	} catch {
		return null
	}
}

/**
 * Whether a `/login` body's assertion is signed by the registered
 * credential it names, checked the way `Handler.webAuthn` checks it.
 */
async function isAuthenticated(
	credentials: Kv.Kv,
	answer: { challenge: Hex.Hex; credential: string },
	body: unknown,
	options: { origin: string[]; rpId: string },
): Promise<boolean> {
	try {
		const stored = await credentials.get<{ publicKey: Hex.Hex }>(
			`${credentialPrefix}${answer.credential}`,
		)
		if (!stored?.publicKey) return false
		const response = Authentication.deserializeResponse(
			body as Parameters<typeof Authentication.deserializeResponse>[0],
		)
		return Authentication.verify({
			challenge: answer.challenge,
			metadata: response.metadata,
			origin: options.origin,
			publicKey: PublicKey.from(stored.publicKey),
			rpId: options.rpId,
			signature: response.signature,
		})
	} catch {
		return false
	}
}
