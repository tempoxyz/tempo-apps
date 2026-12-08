import { SELF } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Base64, Bytes, Hash, Hex, P256, PublicKey, Signature } from 'ox'
import { Authenticator } from 'ox/webauthn'
import { describe, expect, test } from 'vitest'
import { createHandler } from '../src/handler'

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
