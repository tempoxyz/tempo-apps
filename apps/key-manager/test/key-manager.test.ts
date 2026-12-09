import {
	runDurableObjectAlarm,
	runInDurableObject,
	SELF,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Base64, Bytes, Hash, Hex, P256, PublicKey, Signature } from 'ox'
import { Authenticator } from 'ox/webauthn'
import { describe, expect, test } from 'vitest'
import { drainBatch } from '../src/coordinator'
import {
	createHandler,
	maxBodyLength,
	maxNameLength,
	maxUserIdLength,
} from '../src/handler'

const origin = 'https://tempo.xyz'
const rpId = 'tempo.xyz'

function b64url(bytes: Uint8Array): string {
	return Base64.fromBytes(bytes, { pad: false, url: true })
}

function request(path: string, body: unknown): Request {
	return new Request(`https://keys.tempo.xyz${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: origin },
		body: JSON.stringify(body),
	})
}

function post(path: string, body: unknown): Promise<Response> {
	return SELF.fetch(request(path, body))
}

/**
 * The key manager over a KV namespace whose reads take a moment to return,
 * like Workers KV reading from another location: concurrent requests read
 * before either one writes.
 */
function createLaggyHandler() {
	const namespace = env.KEY_STORE
	const laggy = {
		delete: namespace.delete.bind(namespace),
		put: namespace.put.bind(namespace),
		async get(key: string, type: 'json') {
			const value = await namespace.get(key, type)
			await new Promise((resolve) => setTimeout(resolve, 50))
			return value
		},
	} as unknown as KVNamespace
	const handler = createHandler({ ...env, KEY_STORE: laggy })
	return {
		post: (path: string, body: unknown) => handler.fetch(request(path, body)),
	}
}

function challengeOf(options: { publicKey: { challenge: Hex.Hex } }): Hex.Hex {
	return options.publicKey.challenge
}

/** A software P256 passkey that answers the key manager's ceremonies. */
function createPasskey() {
	const privateKey = P256.randomPrivateKey()
	const publicKey = P256.getPublicKey({ privateKey })
	const rawId = Bytes.random(16)
	const id = b64url(rawId)

	/** Registration response (`none` attestation) for `challenge`. */
	function attest(challenge: Hex.Hex) {
		const clientDataJSON = b64url(
			Bytes.fromString(
				Authenticator.getClientDataJSON({
					challenge,
					origin,
					type: 'webauthn.create',
				}),
			),
		)
		const authData = Authenticator.getAuthenticatorData({
			credential: { id: rawId, publicKey },
			flag: 0x45, // UP | UV | AT
			rpId,
		})
		const attestationObject = b64url(
			Hex.toBytes(Authenticator.getAttestationObject({ authData })),
		)
		return {
			attestationObject,
			clientDataJSON,
			id,
			publicKey: PublicKey.toHex(publicKey),
			raw: {
				id,
				type: 'public-key',
				authenticatorAttachment: 'platform',
				rawId: id,
				response: {
					attestationObject,
					authenticatorData: b64url(Hex.toBytes(authData)),
					clientDataJSON,
				},
			},
		}
	}

	/** Authentication response (assertion) signing `challenge`. */
	function assert(challenge: Hex.Hex) {
		const authenticatorData = Authenticator.getAuthenticatorData({
			flag: 0x05, // UP | UV
			rpId,
		})
		const clientDataJSON = Authenticator.getClientDataJSON({
			challenge,
			origin,
		})
		const signature = P256.sign({
			hash: true,
			payload: Bytes.concat(
				Hex.toBytes(authenticatorData),
				Hash.sha256(Bytes.fromString(clientDataJSON)),
			),
			privateKey,
		})
		return {
			id,
			metadata: {
				authenticatorData,
				clientDataJSON,
				challengeIndex: clientDataJSON.indexOf('"challenge"'),
				typeIndex: clientDataJSON.indexOf('"type"'),
				userVerificationRequired: true,
			},
			raw: {
				id,
				type: 'public-key',
				authenticatorAttachment: 'platform',
				rawId: id,
				response: {
					authenticatorData: b64url(Hex.toBytes(authenticatorData)),
					clientDataJSON: b64url(Bytes.fromString(clientDataJSON)),
					signature: b64url(Bytes.random(70)),
				},
			},
			signature: Signature.toHex(signature),
		}
	}

	return { assert, attest, id }
}

async function register(passkey: ReturnType<typeof createPasskey>) {
	const { options } = (await (
		await post('/register/options', { name: 'test@tempo.xyz' })
	).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
	return post('/register', passkey.attest(challengeOf(options)))
}

async function loginOptions(body: Record<string, unknown> = {}) {
	const response = await post('/login/options', body)
	const json = (await response.json()) as {
		options?: { publicKey: { challenge: Hex.Hex } }
	}
	return { response, challenge: json.options?.publicKey.challenge as Hex.Hex }
}

describe('POST /register', () => {
	test('registers a passkey', async () => {
		const passkey = createPasskey()
		const response = await register(passkey)
		expect(response.status).toBe(200)
		expect(
			((await response.json()) as { credentialId: string }).credentialId,
		).toBe(passkey.id)
	})

	test('only one of two concurrent registrations of a credential succeeds', async () => {
		const passkey = createPasskey()
		const challenges = await Promise.all(
			[0, 1].map(async () => {
				const { options } = (await (
					await post('/register/options', { name: 'test@tempo.xyz' })
				).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
				return challengeOf(options)
			}),
		)
		const laggy = createLaggyHandler()
		const responses = await Promise.all(
			challenges.map((challenge) =>
				laggy.post('/register', passkey.attest(challenge)),
			),
		)
		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 400,
		])
	})

	test('rejects a percent-encoded alias of /register and stores nothing', async () => {
		const passkey = createPasskey()
		const { options } = (await (
			await post('/register/options', { name: 'test@tempo.xyz' })
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		const challenge = challengeOf(options)
		const response = await post('/%72egister', passkey.attest(challenge))
		expect(response.status).toBe(400)
		expect(await env.KEY_STORE.get(`credential:${passkey.id}`)).toBeNull()
		expect((await post('/register', passkey.attest(challenge))).status).toBe(
			200,
		)
	})

	test('rejects a credential ID longer than WebAuthn allows before claiming', async () => {
		const passkey = createPasskey()
		const { options } = (await (
			await post('/register/options', { name: 'test@tempo.xyz' })
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		const response = await post('/register', {
			...passkey.attest(challengeOf(options)),
			id: 'a'.repeat(1365),
		})
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			error: 'Missing or expired challenge',
		})
	})

	test('rejects registering an existing credential again', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const response = await register(passkey)
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			error: 'Credential already exists',
		})
	})
})

describe('POST /login', () => {
	test('signs in with a server challenge', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()
		const response = await post('/login', passkey.assert(challenge))
		expect(response.status).toBe(200)
	})

	test('signs in with a caller challenge', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const challenge = Hex.random(32)
		const { response: options } = await loginOptions({ challenge })
		expect(options.status).toBe(200)
		const response = await post('/login', passkey.assert(challenge))
		expect(response.status).toBe(200)
	})

	test('a failed attempt leaves the challenge usable', async () => {
		const passkey = createPasskey()
		const other = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()
		const wrong = {
			...passkey.assert(challenge),
			signature: other.assert(challenge).signature,
		}
		expect((await post('/login', wrong)).status).toBe(400)
		expect((await post('/login', passkey.assert(challenge))).status).toBe(200)
	})

	test('rejects replaying an assertion', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()
		const assertion = passkey.assert(challenge)
		expect((await post('/login', assertion)).status).toBe(200)
		const response = await post('/login', assertion)
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			error: 'Missing or expired challenge',
		})
	})

	test('rejects replaying an assertion after asking for its challenge again', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()
		const assertion = passkey.assert(challenge)
		expect((await post('/login', assertion)).status).toBe(200)

		await loginOptions({ challenge })
		const response = await post('/login', assertion)
		expect(response.status).toBe(400)
	})

	test('only one of two concurrent logins with the same assertion succeeds', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()
		const assertion = passkey.assert(challenge)
		const laggy = createLaggyHandler()
		const responses = await Promise.all([
			laggy.post('/login', assertion),
			laggy.post('/login', assertion),
		])
		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 400,
		])
	})
})

function coordinatorFor(key: string) {
	return env.KEY_COORDINATOR.get(env.KEY_COORDINATOR.idFromName(key))
}

/** Makes every claim held in `key`'s object lapse. */
function lapseClaims(key: string) {
	return runInDurableObject(coordinatorFor(key), (_, state) => {
		state.storage.sql.exec(
			'UPDATE pending_challenges SET claimed_until = ?',
			Date.now() - 1,
		)
		state.storage.sql.exec(
			'UPDATE credential_claims SET claimed_until = ?',
			Date.now() - 1,
		)
	})
}

function rows(key: string, query: string) {
	return runInDurableObject(coordinatorFor(key), (_, state) =>
		state.storage.sql.exec(query).toArray(),
	)
}

function tables(key: string) {
	return rows(
		key,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'",
	)
}

describe('used challenges', () => {
	test('another credential can sign in over a caller challenge one credential used', async () => {
		const passkey = createPasskey()
		const other = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		expect((await register(other)).status).toBe(200)
		const challenge = Hex.random(32)

		await loginOptions({ challenge })
		expect((await post('/login', passkey.assert(challenge))).status).toBe(200)

		const { response: options } = await loginOptions({ challenge })
		expect(options.status).toBe(200)
		expect((await post('/login', other.assert(challenge))).status).toBe(200)
		await loginOptions({ challenge })
		expect((await post('/login', passkey.assert(challenge))).status).toBe(400)
	})

	test('keeps a fixed-size record of a used caller challenge', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const challenge = Hex.random(1024)
		await loginOptions({ challenge })
		expect((await post('/login', passkey.assert(challenge))).status).toBe(200)

		const key = `challenge:${challenge}`
		expect(await rows(key, 'SELECT key FROM pending_challenges')).toEqual([])
		const used = await rows(key, 'SELECT digest FROM used_challenges')
		expect(used).toHaveLength(1)
		expect(used[0]?.digest).toHaveLength(66)
	})

	test('the alarm drops expired challenges by their indexed expiry', async () => {
		const challenge = Hex.random(32)
		const key = `challenge:${challenge}`
		await loginOptions({ challenge })
		const plan = await rows(
			key,
			'EXPLAIN QUERY PLAN DELETE FROM pending_challenges WHERE expires_at <= 0',
		)
		expect(JSON.stringify(plan)).toContain('pending_challenges_expires_at')

		await runInDurableObject(coordinatorFor(key), (_, state) => {
			state.storage.sql.exec(
				'UPDATE pending_challenges SET expires_at = ?',
				Date.now() - 1,
			)
		})
		expect(await runDurableObjectAlarm(coordinatorFor(key))).toBe(true)
		// Nothing was used or registered, so the object keeps no tables.
		expect(await tables(key)).toEqual([])
	})

	test('a login answering a challenge that was never issued stores nothing', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const challenge = Hex.random(32)
		const response = await post('/login', passkey.assert(challenge))
		expect(response.status).toBe(400)
		expect(await tables(`challenge:${challenge}`)).toEqual([])
	})

	test('the alarm keeps an object holding a used challenge', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const challenge = Hex.random(32)
		const key = `challenge:${challenge}`
		await loginOptions({ challenge })
		const assertion = passkey.assert(challenge)
		expect((await post('/login', assertion)).status).toBe(200)
		await loginOptions({ challenge })
		await runInDurableObject(coordinatorFor(key), (_, state) => {
			state.storage.sql.exec(
				'UPDATE pending_challenges SET expires_at = ?',
				Date.now() - 1,
			)
		})
		expect(await runDurableObjectAlarm(coordinatorFor(key))).toBe(true)
		expect(await rows(key, 'SELECT digest FROM used_challenges')).toHaveLength(
			1,
		)
		await loginOptions({ challenge })
		expect((await post('/login', assertion)).status).toBe(400)
	})
})

describe('claims', () => {
	test('a claim whose request never finished lapses', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const challenge = Hex.random(32)
		const key = `challenge:${challenge}`
		await loginOptions({ challenge })
		expect(await coordinatorFor(key).claim(key, passkey.id)).not.toBeNull()

		expect((await post('/login', passkey.assert(challenge))).status).toBe(400)
		await lapseClaims(key)
		expect((await post('/login', passkey.assert(challenge))).status).toBe(200)
	})

	test('a lapsed claim can not use a challenge another request claimed', async () => {
		const challenge = Hex.random(32)
		const key = `challenge:${challenge}`
		await loginOptions({ challenge })
		const stub = coordinatorFor(key)
		const first = await stub.claim(key, 'a')
		await lapseClaims(key)
		const second = await stub.claim(key, 'a')
		expect(second).not.toBeNull()
		await runInDurableObject(stub, async (instance) => {
			expect(await instance.consume(key, 'a', first as string)).toBe(false)
			expect(await instance.consume(key, 'a', second as string)).toBe(true)
		})
	})

	test('a call missing an argument fails instead of claiming or using a challenge', async () => {
		const challenge = Hex.random(32)
		const key = `challenge:${challenge}`
		await loginOptions({ challenge })
		await runInDurableObject(coordinatorFor(key), async (instance) => {
			// Calls as made by a Worker deployed before these arguments.
			const legacy = instance as unknown as {
				claim: (key: string) => Promise<string | null>
				consume: (key: string) => Promise<boolean>
			}
			await expect(legacy.claim(key)).rejects.toThrow('Missing credential')
			await expect(legacy.consume(key)).rejects.toThrow('Missing credential')
		})
		expect(await rows(key, 'SELECT claim FROM pending_challenges')).toEqual([
			{ claim: null },
		])
		expect(await coordinatorFor(key).claim(key, 'a')).not.toBeNull()
	})

	test('a credential claim whose registration never finished lapses', async () => {
		const passkey = createPasskey()
		const key = `credential:${passkey.id}`
		expect(await coordinatorFor(key).claimCredential(key)).not.toBeNull()

		const response = await register(passkey)
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			error: 'Credential already exists',
		})
		await lapseClaims(key)
		expect((await register(passkey)).status).toBe(200)
	})

	test('a registration whose claim lapsed and was taken while writing fails', async () => {
		const passkey = createPasskey()
		const key = `credential:${passkey.id}`
		const namespace = env.KEY_STORE
		let taken: string | null = null
		const slow = {
			delete: namespace.delete.bind(namespace),
			get: namespace.get.bind(namespace),
			async put(...args: Parameters<KVNamespace['put']>) {
				if (args[0] === key) {
					await lapseClaims(key)
					taken = await coordinatorFor(key).claimCredential(key)
				}
				return namespace.put(...args)
			},
		} as unknown as KVNamespace
		const handler = createHandler({ ...env, KEY_STORE: slow })
		const { options } = (await (
			await handler.fetch(request('/register/options', { name: 'a@tempo.xyz' }))
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		const response = await handler.fetch(
			request('/register', passkey.attest(challengeOf(options))),
		)
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({
			error: 'Credential already exists',
		})
		expect(taken).not.toBeNull()
		expect(
			await rows(key, 'SELECT registered, claim FROM credential_claims'),
		).toEqual([{ registered: 0, claim: taken }])
	})

	test('a credential write past its deadline fails and keeps the claim', async () => {
		const passkey = createPasskey()
		const key = `credential:${passkey.id}`
		const namespace = env.KEY_STORE
		const hung = {
			delete: namespace.delete.bind(namespace),
			get: namespace.get.bind(namespace),
			put: (...args: Parameters<KVNamespace['put']>) =>
				args[0] === key ? new Promise(() => {}) : namespace.put(...args),
		} as unknown as KVNamespace
		const handler = createHandler(
			{ ...env, KEY_STORE: hung },
			{ writeTimeout: 50 },
		)
		const { options } = (await (
			await handler.fetch(request('/register/options', { name: 'a@tempo.xyz' }))
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		const response = await handler
			.fetch(request('/register', passkey.attest(challengeOf(options))))
			.catch(() => undefined)
		expect(response?.ok).not.toBe(true)
		const [claim] = await rows(
			key,
			'SELECT registered, claim, claimed_until FROM credential_claims',
		)
		expect(claim?.registered).toBe(0)
		expect(claim?.claim).not.toBeNull()
		expect(claim?.claimed_until as number).toBeGreaterThan(Date.now())
	})

	test('a registration whose challenge claim lapsed and was taken keeps no credential', async () => {
		const passkey = createPasskey()
		const key = `credential:${passkey.id}`
		const namespace = env.KEY_STORE
		let challengeKey = ''
		let taken: string | null = null
		const slow = {
			delete: namespace.delete.bind(namespace),
			get: namespace.get.bind(namespace),
			async put(...args: Parameters<KVNamespace['put']>) {
				await namespace.put(...args)
				if (args[0] === key) {
					await lapseClaims(challengeKey)
					taken = await coordinatorFor(challengeKey).claim(
						challengeKey,
						passkey.id,
					)
				}
			},
		} as unknown as KVNamespace
		const handler = createHandler({ ...env, KEY_STORE: slow })
		const { options } = (await (
			await handler.fetch(request('/register/options', { name: 'a@tempo.xyz' }))
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		challengeKey = `challenge:${challengeOf(options)}`
		const response = await handler
			.fetch(request('/register', passkey.attest(challengeOf(options))))
			.catch(() => undefined)
		expect(response?.ok).not.toBe(true)
		expect(taken).not.toBeNull()
		expect(await namespace.get(key)).toBeNull()
		expect(await rows(key, 'SELECT * FROM credential_claims')).toEqual([])
		expect((await register(passkey)).status).toBe(200)
	})

	test('a lapsed credential claim whose credential was written stays registered', async () => {
		const key = `credential:${createPasskey().id}`
		const stub = coordinatorFor(key)
		expect(await stub.claimCredential(key)).not.toBeNull()
		await env.KEY_STORE.put(key, JSON.stringify({ publicKey: '0x' }))
		await lapseClaims(key)
		expect(await stub.claimCredential(key)).toBeNull()
		await env.KEY_STORE.delete(key)
		expect(await stub.claimCredential(key)).toBeNull()
	})
})

describe('request limits', () => {
	test('rejects a body larger than the limit before reading it', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()
		const assertion = passkey.assert(challenge)
		const response = await post('/login', {
			...assertion,
			padding: 'a'.repeat(maxBodyLength),
		})
		expect(response.status).toBe(413)
		expect(await response.json()).toEqual({ error: 'Request body too large' })
		expect((await post('/login', assertion)).status).toBe(200)
	})

	test('rejects a body without a length larger than the limit', async () => {
		const chunk = new TextEncoder().encode('a'.repeat(1024))
		// Never ends, so the request only finishes if it is cut off.
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(chunk)
			},
		})
		const response = await SELF.fetch('https://keys.tempo.xyz/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: origin },
			body,
			duplex: 'half',
		} as RequestInit)
		expect(response.status).toBe(413)
	})

	test('passes a POST to a route that takes no body on without reading it', async () => {
		// Never ends, so the request only finishes if the body is left unread.
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024))
			},
		})
		const response = await SELF.fetch('https://keys.tempo.xyz/logout', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': String(maxBodyLength + 1),
				Origin: origin,
			},
			body,
			duplex: 'half',
		} as RequestInit)
		expect(response.status).not.toBe(413)
	})

	test('rejects a registration name or userId that is not a string or is longer than is stored', async () => {
		const name = 'a'.repeat(maxNameLength)
		const userId = 'é'.repeat(maxUserIdLength / 2)
		expect((await post('/register/options', { name, userId })).status).toBe(200)
		for (const body of [
			{ name: `${name}a` },
			{ name: 'test@tempo.xyz', userId: `${userId}a` },
			{ name: { value: name } },
			{ name: [name] },
			{ name: 'test@tempo.xyz', userId: [userId] },
			{ name: 'test@tempo.xyz', userId: 1 },
		]) {
			const response = await post('/register/options', body)
			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({
				error: 'Invalid name or userId',
			})
		}
	})

	test('a login that fails verification does not claim the challenge', async () => {
		const passkey = createPasskey()
		const other = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const { challenge } = await loginOptions()

		const claims: string[] = []
		const namespace = env.KEY_COORDINATOR
		const counting = {
			idFromName: namespace.idFromName.bind(namespace),
			get(id: DurableObjectId) {
				const stub = namespace.get(id)
				return new Proxy(stub, {
					get(target, property) {
						if (property === 'claim') claims.push(property)
						return Reflect.get(target, property)
					},
				})
			},
		} as unknown as typeof namespace
		const handler = createHandler({ ...env, KEY_COORDINATOR: counting })

		for (const body of [
			// Signed by another key.
			{
				...passkey.assert(challenge),
				signature: other.assert(challenge).signature,
			},
			// An unregistered credential.
			other.assert(challenge),
		]) {
			const response = await handler.fetch(request('/login', body))
			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({ error: 'Authentication failed' })
		}
		expect(claims).toEqual([])

		const response = await handler.fetch(
			request('/login', passkey.assert(challenge)),
		)
		expect(response.status).toBe(200)
		expect(claims).toEqual(['claim'])
	})
})

describe('rejections', () => {
	test('carry CORS headers', async () => {
		const passkey = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const missing = await post('/login', passkey.assert(Hex.random(32)))
		expect(missing.status).toBe(400)
		expect(missing.headers.get('access-control-allow-origin')).toBe('*')
		expect(await missing.json()).toEqual({
			error: 'Missing or expired challenge',
		})

		const unreadable = await post('/login', { id: passkey.id })
		expect(unreadable.status).toBe(400)
		expect(unreadable.headers.get('access-control-allow-origin')).toBe('*')
	})
})

describe('state from the single shared object', () => {
	test('is kept by the alarm until it is moved', async () => {
		const name = `legacy:${Hex.random(8)}`
		const key = `challenge:${Hex.random(32)}`
		await runInDurableObject(coordinatorFor(name), async (instance, state) => {
			state.storage.sql.exec(
				'CREATE TABLE challenges (key TEXT PRIMARY KEY, state TEXT NOT NULL, value TEXT, expires_at INTEGER)',
			)
			state.storage.sql.exec(
				"INSERT INTO challenges (key, state) VALUES (?, 'used')",
				key,
			)
			// A Worker still on the old version issues a challenge here.
			await instance.arm(key, '{}', 60)
			state.storage.sql.exec(
				'UPDATE pending_challenges SET expires_at = ?',
				Date.now() - 1,
			)
		})
		expect(await runDurableObjectAlarm(coordinatorFor(name))).toBe(true)
		expect(await rows(name, 'SELECT key FROM challenges')).toEqual([{ key }])
	})

	test('is moved to per-key objects before a login is accepted', async () => {
		const passkey = createPasskey()
		const legacy = createPasskey()
		expect((await register(passkey)).status).toBe(200)
		const challenge = Hex.random(32)
		const credential = `credential:${legacy.id}`
		await runInDurableObject(coordinatorFor('default'), (_, state) => {
			state.storage.sql.exec(
				'CREATE TABLE challenges (key TEXT PRIMARY KEY, state TEXT NOT NULL, value TEXT, expires_at INTEGER)',
			)
			state.storage.sql.exec(
				"INSERT INTO challenges (key, state) VALUES (?, 'used')",
				`challenge:${challenge}`,
			)
			state.storage.sql.exec('CREATE TABLE credentials (key TEXT PRIMARY KEY)')
			state.storage.sql.exec(
				'INSERT INTO credentials (key) VALUES (?)',
				credential,
			)
		})
		await env.KEY_STORE.put(credential, JSON.stringify({ publicKey: '0x' }))

		const handler = createHandler(env)
		const options = await handler.fetch(
			request('/login/options', { challenge }),
		)
		expect(options.status).toBe(200)
		const response = await handler.fetch(
			request('/login', passkey.assert(challenge)),
		)
		expect(response.status).toBe(400)

		expect(
			await rows(
				'default',
				"SELECT name FROM sqlite_master WHERE name IN ('challenges', 'credentials')",
			),
		).toEqual([])
		expect(await coordinatorFor(credential).claimCredential(credential)).toBe(
			null,
		)
	})

	test('a credential ID whose registration never wrote its credential can be registered', async () => {
		const passkey = createPasskey()
		const credential = `credential:${passkey.id}`
		await runInDurableObject(coordinatorFor('default'), (_, state) => {
			state.storage.sql.exec('CREATE TABLE credentials (key TEXT PRIMARY KEY)')
			state.storage.sql.exec(
				'INSERT INTO credentials (key) VALUES (?)',
				credential,
			)
		})
		const handler = createHandler(env)
		const { options } = (await (
			await handler.fetch(request('/register/options', { name: 'a@tempo.xyz' }))
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		const response = await handler.fetch(
			request('/register', passkey.attest(challengeOf(options))),
		)
		expect(response.status).toBe(200)
	})

	test('moves in bounded batches and keeps each batch moved', async () => {
		const count = drainBatch * 2 + 5
		const challenges = Array.from(
			{ length: count },
			() => `challenge:${Hex.random(32)}`,
		)
		const legacy = coordinatorFor('default')
		await runInDurableObject(legacy, (_, state) => {
			state.storage.sql.exec(
				'CREATE TABLE challenges (key TEXT PRIMARY KEY, state TEXT NOT NULL, value TEXT, expires_at INTEGER)',
			)
			for (const key of challenges)
				state.storage.sql.exec(
					"INSERT INTO challenges (key, state) VALUES (?, 'used')",
					key,
				)
		})

		expect(await legacy.drainLegacy()).toBe(false)
		expect(await rows('default', 'SELECT key FROM challenges')).toHaveLength(
			count - drainBatch,
		)

		const passkey = createPasskey()
		const handler = createHandler(env)
		const { options } = (await (
			await handler.fetch(request('/register/options', { name: 'a@tempo.xyz' }))
		).json()) as { options: { publicKey: { challenge: Hex.Hex } } }
		expect(
			(
				await handler.fetch(
					request('/register', passkey.attest(challengeOf(options))),
				)
			).status,
		).toBe(200)
		expect(
			await rows(
				'default',
				"SELECT name FROM sqlite_master WHERE name = 'challenges'",
			),
		).toEqual([])
		for (const key of challenges.slice(-3))
			expect(
				await rows(key, 'SELECT digest FROM used_challenges'),
			).toHaveLength(1)
	})
})
