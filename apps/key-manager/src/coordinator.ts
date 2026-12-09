import { DurableObject } from 'cloudflare:workers'
import { Bytes, Hash, type Hex } from 'ox'

/** How long one `/login` or `/register` request may hold a claim, in seconds. */
export const claimTtl = 60

/** Most rows one `drainLegacy` call moves, so each call's fan-out stays bounded. */
export const drainBatch = 100

/** Marks a challenge as used for every credential (legacy rows). */
const anyCredential = '*'

type PendingRow = {
	value: string
	expires_at: number
	claim: string | null
	claimed_until: number | null
}

type CredentialRow = {
	registered: number
	claim: string | null
	claimed_until: number | null
}

/**
 * Makes the key manager's check-then-write steps atomic. Workers KV is
 * eventually consistent, so two requests can both read a key before either
 * writes it. Each object is named after the one key it guards (a challenge
 * or a credential ID), runs one request at a time, and keeps:
 *
 * - The pending challenge, until it expires or a `/login` or `/register`
 *   request succeeds with it. A request claims it first; a claim lapses
 *   after `claimTtl` seconds, so a request that never finishes can't hold it.
 * - A fixed-size digest of each (challenge, credential) pair that has been
 *   used, so that credential's response to that challenge is accepted once.
 *   WebAuthn responses don't expire, so these digests are kept.
 * - Whether the credential ID has been registered, so only one registration
 *   of an ID wins.
 */
export class KeyCoordinator extends DurableObject<Cloudflare.Env> {
	/**
	 * Whether this object's tables exist. They are created by the first call
	 * that stores something, so a request that only finds nothing (such as a
	 * login answering a challenge that was never issued) leaves no state.
	 */
	private ready: boolean | undefined

	private hasSchema(): boolean {
		this.ready ??=
			this.ctx.storage.sql
				.exec(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_challenges'",
				)
				.toArray().length > 0
		return this.ready
	}

	private schema(): void {
		if (this.hasSchema()) return
		const { sql } = this.ctx.storage
		sql.exec(
			'CREATE TABLE IF NOT EXISTS pending_challenges (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL, claim TEXT, claimed_until INTEGER)',
		)
		sql.exec(
			'CREATE INDEX IF NOT EXISTS pending_challenges_expires_at ON pending_challenges (expires_at)',
		)
		sql.exec(
			'CREATE TABLE IF NOT EXISTS used_challenges (digest TEXT PRIMARY KEY)',
		)
		sql.exec(
			'CREATE TABLE IF NOT EXISTS credential_claims (key TEXT PRIMARY KEY, registered INTEGER NOT NULL, claim TEXT, claimed_until INTEGER)',
		)
		this.ready = true
	}

	private pending(key: string): PendingRow | undefined {
		if (!this.hasSchema()) return undefined
		return this.ctx.storage.sql
			.exec<PendingRow>(
				'SELECT value, expires_at, claim, claimed_until FROM pending_challenges WHERE key = ?',
				key,
			)
			.toArray()[0]
	}

	private isUsed(key: string, credential: string): boolean {
		if (!this.hasSchema()) return false
		const digests = [digest(key, credential), digest(key, anyCredential)]
		return (
			this.ctx.storage.sql
				.exec(
					'SELECT 1 FROM used_challenges WHERE digest IN (?, ?)',
					...digests,
				)
				.toArray().length > 0
		)
	}

	/**
	 * Issues a challenge. Returns `false` while a request holds a claim on it.
	 * A used challenge can be issued again: `claim` refuses each credential's
	 * second response to it.
	 */
	async arm(key: string, value: string, ttl: number): Promise<boolean> {
		const now = Date.now()
		const row = this.pending(key)
		if (row && isHeld(row, now)) return false
		this.schema()
		const expiresAt = now + ttl * 1_000
		this.ctx.storage.sql.exec(
			'INSERT OR REPLACE INTO pending_challenges (key, value, expires_at, claim, claimed_until) VALUES (?, ?, ?, NULL, NULL)',
			key,
			value,
			expiresAt,
		)
		await this.schedule(expiresAt)
		return true
	}

	/** Reads an issued challenge that hasn't expired. */
	async read(key: string): Promise<string | undefined> {
		const row = this.pending(key)
		if (!row || row.expires_at <= Date.now()) return undefined
		return row.value
	}

	/**
	 * Claims a pending challenge for one request answering it with
	 * `credential`. Returns the claim, or `null` when the challenge is
	 * missing, expired, held by another request, or already used by
	 * `credential`.
	 */
	async claim(key: string, credential: string): Promise<string | null> {
		assertStrings({ key, credential })
		const now = Date.now()
		const row = this.pending(key)
		if (!row || row.expires_at <= now || isHeld(row, now)) return null
		if (this.isUsed(key, credential)) return null
		const claim = crypto.randomUUID()
		const claimedUntil = now + claimTtl * 1_000
		this.ctx.storage.sql.exec(
			'UPDATE pending_challenges SET claim = ?, claimed_until = ? WHERE key = ?',
			claim,
			claimedUntil,
			key,
		)
		await this.schedule(Math.max(row.expires_at, claimedUntil))
		return claim
	}

	/** Gives up a claim after its request failed. */
	async release(key: string, claim: string): Promise<void> {
		assertStrings({ key, claim })
		if (!this.hasSchema()) return
		this.ctx.storage.sql.exec(
			'UPDATE pending_challenges SET claim = NULL, claimed_until = NULL WHERE key = ? AND claim = ?',
			key,
			claim,
		)
	}

	/**
	 * Uses a claimed challenge: drops it and records that `credential`
	 * answered it. Returns `false` when `claim` no longer holds it.
	 */
	async consume(
		key: string,
		credential: string,
		claim: string,
	): Promise<boolean> {
		assertStrings({ key, credential, claim })
		return this.ctx.storage.transactionSync(() => {
			if (this.pending(key)?.claim !== claim) return false
			this.ctx.storage.sql.exec(
				'DELETE FROM pending_challenges WHERE key = ?',
				key,
			)
			this.ctx.storage.sql.exec(
				'INSERT OR IGNORE INTO used_challenges (digest) VALUES (?)',
				digest(key, credential),
			)
			return true
		})
	}

	/** Records a challenge used before digests were kept per credential. */
	async markUsed(key: string): Promise<void> {
		this.schema()
		this.ctx.storage.sql.exec(
			'INSERT OR IGNORE INTO used_challenges (digest) VALUES (?)',
			digest(key, anyCredential),
		)
	}

	/**
	 * Claims a credential ID for one registration. Returns the claim, or
	 * `null` when the ID is registered or another registration holds it.
	 */
	async claimCredential(key: string): Promise<string | null> {
		const now = Date.now()
		const row = this.hasSchema()
			? this.ctx.storage.sql
					.exec<CredentialRow>(
						'SELECT registered, claim, claimed_until FROM credential_claims WHERE key = ?',
						key,
					)
					.toArray()[0]
			: undefined
		if (row?.registered) return null
		if (row && isHeld(row, now)) return null
		this.schema()
		const claim = crypto.randomUUID()
		this.ctx.storage.sql.exec(
			'INSERT OR REPLACE INTO credential_claims (key, registered, claim, claimed_until) VALUES (?, 0, ?, ?)',
			key,
			claim,
			now + claimTtl * 1_000,
		)
		// A lapsed claim's registration may have written the credential
		// without confirming it. The claim above is held while KV is read.
		if (row && (await this.env.KEY_STORE.get(key)) !== null) {
			await this.confirmCredential(key, claim)
			return null
		}
		return claim
	}

	/**
	 * Marks a claimed credential ID as registered. Returns `false` when
	 * `claim` no longer holds it.
	 */
	async confirmCredential(key: string, claim: string): Promise<boolean> {
		if (!this.hasSchema()) return false
		return (
			this.ctx.storage.sql.exec(
				'UPDATE credential_claims SET registered = 1, claim = NULL, claimed_until = NULL WHERE key = ? AND claim = ?',
				key,
				claim,
			).rowsWritten > 0
		)
	}

	/** Gives up a credential claim after its registration failed. */
	async releaseCredential(key: string, claim: string): Promise<void> {
		if (!this.hasSchema()) return
		this.ctx.storage.sql.exec(
			'DELETE FROM credential_claims WHERE key = ? AND claim = ? AND registered = 0',
			key,
			claim,
		)
	}

	/**
	 * Records a credential ID claimed before it had its own object, as a
	 * lapsed claim: the next claim checks KV, so an ID whose registration
	 * never wrote its credential can be registered.
	 */
	async importCredential(key: string): Promise<void> {
		this.schema()
		this.ctx.storage.sql.exec(
			"INSERT OR IGNORE INTO credential_claims (key, registered, claim, claimed_until) VALUES (?, 0, 'legacy', 0)",
			key,
		)
	}

	/** Forgets a credential ID whose credential was deleted. */
	async forgetCredential(key: string): Promise<void> {
		if (!this.hasSchema()) return
		this.ctx.storage.sql.exec(
			'DELETE FROM credential_claims WHERE key = ?',
			key,
		)
	}

	/**
	 * Moves state kept by the single object that served every key before
	 * objects were named per key: used challenges and claimed credential IDs
	 * go to their own objects. Pending challenges are dropped. Moves at most
	 * `drainBatch` rows per call and deletes each batch once moved, so a
	 * failed call keeps the progress before it. Returns `true` once nothing
	 * is left to move (always, on any other object).
	 */
	async drainLegacy(): Promise<boolean> {
		return this.ctx.blockConcurrencyWhile(async () => {
			const { sql } = this.ctx.storage
			const tables = sql
				.exec<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('challenges', 'credentials')",
				)
				.toArray()
				.map((table) => table.name)
			const object = (key: string) =>
				this.env.KEY_COORDINATOR.get(this.env.KEY_COORDINATOR.idFromName(key))
			const legacy = [
				{
					table: 'challenges',
					select: "SELECT key FROM challenges WHERE state = 'used' LIMIT ?",
					move: (key: string) => object(key).markUsed(key),
				},
				{
					table: 'credentials',
					select: 'SELECT key FROM credentials LIMIT ?',
					move: (key: string) => object(key).importCredential(key),
				},
			] as const
			for (const { table, select, move } of legacy) {
				if (!tables.includes(table)) continue
				const keys = sql
					.exec<{ key: string }>(select, drainBatch)
					.toArray()
					.map(({ key }) => key)
				await Promise.all(keys.map(move))
				for (const key of keys)
					sql.exec(`DELETE FROM ${table} WHERE key = ?`, key)
				if (keys.length === drainBatch) return false
				sql.exec(`DROP TABLE ${table}`)
			}
			return true
		})
	}

	private async schedule(at: number): Promise<void> {
		const alarm = await this.ctx.storage.getAlarm()
		if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at)
	}

	/**
	 * Drops challenges that expired and aren't held by a request, and the
	 * object's storage once nothing is left in it.
	 */
	async alarm(): Promise<void> {
		if (!this.hasSchema()) return
		const now = Date.now()
		const { sql } = this.ctx.storage
		sql.exec(
			'DELETE FROM pending_challenges WHERE expires_at <= ? AND (claimed_until IS NULL OR claimed_until <= ?)',
			now,
			now,
		)
		const [next] = sql
			.exec<{ at: number | null }>(
				'SELECT MIN(MAX(expires_at, COALESCE(claimed_until, 0))) AS at FROM pending_challenges',
			)
			.toArray()
		if (next?.at) return this.ctx.storage.setAlarm(next.at)
		// Kept as well: state from the single shared object not yet moved.
		const [kept] = sql
			.exec<{ count: number }>(
				"SELECT (SELECT COUNT(*) FROM used_challenges) + (SELECT COUNT(*) FROM credential_claims) + (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('challenges', 'credentials')) AS count",
			)
			.toArray()
		if (kept?.count) return
		await this.ctx.storage.deleteAll()
		this.ready = false
	}
}

/**
 * Rejects a call missing an argument, such as one from a Worker deployed
 * before this object's methods took them, so it fails instead of
 * succeeding without the check that argument is for.
 */
function assertStrings(args: Record<string, unknown>): void {
	for (const [name, value] of Object.entries(args))
		if (typeof value !== 'string') throw new TypeError(`Missing ${name}`)
}

function isHeld(
	row: { claim: string | null; claimed_until: number | null },
	now: number,
): boolean {
	return row.claim !== null && (row.claimed_until ?? 0) > now
}

/** A fixed-size digest of a used (challenge, credential) pair. */
function digest(key: string, credential: string): Hex.Hex {
	return Hash.sha256(Bytes.fromString(`${key}\n${credential}`), { as: 'Hex' })
}
