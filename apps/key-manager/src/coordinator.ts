import { DurableObject } from 'cloudflare:workers'

type ChallengeRow = {
	state: 'pending' | 'claimed' | 'used'
	value: string | null
	expires_at: number | null
}

/**
 * Makes the key manager's check-then-write steps atomic. Workers KV is
 * eventually consistent, so two requests can both read a key before either
 * writes it. This object runs one request at a time and keeps:
 *
 * - WebAuthn challenges: `pending` once issued, `claimed` while a
 *   `/login` or `/register` request is checking it, and `used` for good
 *   once that request succeeds, so it can't be issued or accepted again.
 * - Credential IDs that have been registered, so only one registration of
 *   an ID wins.
 */
export class KeyCoordinator extends DurableObject<Cloudflare.Env> {
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env)
		ctx.storage.sql.exec(
			'CREATE TABLE IF NOT EXISTS challenges (key TEXT PRIMARY KEY, state TEXT NOT NULL, value TEXT, expires_at INTEGER)',
		)
		ctx.storage.sql.exec(
			'CREATE TABLE IF NOT EXISTS credentials (key TEXT PRIMARY KEY)',
		)
	}

	private challenge(key: string): ChallengeRow | undefined {
		return this.ctx.storage.sql
			.exec<ChallengeRow>(
				'SELECT state, value, expires_at FROM challenges WHERE key = ?',
				key,
			)
			.toArray()[0]
	}

	private isLive(row: ChallengeRow): boolean {
		return row.expires_at === null || row.expires_at > Date.now()
	}

	/**
	 * Issues a challenge. Returns `false` when it has already been used, or is
	 * being checked by a request, so it can't be issued again.
	 */
	async arm(key: string, value: string, ttl: number): Promise<boolean> {
		const row = this.challenge(key)
		if (row?.state === 'used') return false
		// A claim that expired without being released may have succeeded.
		if (row?.state === 'claimed') return false
		const expiresAt = Date.now() + ttl * 1_000
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO challenges (key, state, value, expires_at) VALUES (?, 'pending', ?, ?)",
			key,
			value,
			expiresAt,
		)
		if ((await this.ctx.storage.getAlarm()) === null)
			await this.ctx.storage.setAlarm(expiresAt)
		return true
	}

	/** Reads an issued challenge that is still pending or claimed. */
	async read(key: string): Promise<string | undefined> {
		const row = this.challenge(key)
		if (!row || row.state === 'used' || !this.isLive(row)) return undefined
		return row.value ?? undefined
	}

	/** Claims a pending challenge for one request. Only one caller wins. */
	async claim(key: string): Promise<boolean> {
		const row = this.challenge(key)
		if (!row || row.state !== 'pending' || !this.isLive(row)) return false
		this.ctx.storage.sql.exec(
			"UPDATE challenges SET state = 'claimed' WHERE key = ?",
			key,
		)
		return true
	}

	/** Returns a claimed challenge to pending after a request failed. */
	async release(key: string): Promise<void> {
		this.ctx.storage.sql.exec(
			"UPDATE challenges SET state = 'pending' WHERE key = ? AND state = 'claimed'",
			key,
		)
	}

	/** Marks a challenge as used for good. */
	async consume(key: string): Promise<void> {
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO challenges (key, state, value, expires_at) VALUES (?, 'used', NULL, NULL)",
			key,
		)
	}

	/** Claims a credential ID. Only one caller wins. */
	async claimCredential(key: string): Promise<boolean> {
		const inserted = this.ctx.storage.sql
			.exec(
				'INSERT INTO credentials (key) VALUES (?) ON CONFLICT DO NOTHING RETURNING key',
				key,
			)
			.toArray()
		return inserted.length === 1
	}

	async releaseCredential(key: string): Promise<void> {
		this.ctx.storage.sql.exec('DELETE FROM credentials WHERE key = ?', key)
	}

	/** Drops challenges that expired without being used. */
	async alarm(): Promise<void> {
		this.ctx.storage.sql.exec(
			"DELETE FROM challenges WHERE state = 'pending' AND expires_at <= ?",
			Date.now(),
		)
		const [next] = this.ctx.storage.sql
			.exec<{ expires_at: number }>(
				"SELECT MIN(expires_at) AS expires_at FROM challenges WHERE state = 'pending'",
			)
			.toArray()
		if (next?.expires_at) await this.ctx.storage.setAlarm(next.expires_at)
	}
}
