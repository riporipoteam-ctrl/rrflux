/**
 * Anticheat P0 gates (server-side, no kernel): velocity/daily caps and
 * idempotency ledgers for the client-trust faucets in econ.app.ts.
 * Tables are created lazily (prod D1 schema drifts from migrations).
 */

export const ANTICHEAT_SCHEMA_DDL: string[] = [
	`CREATE TABLE IF NOT EXISTS anticheat_reward_log (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER NOT NULL,
		reward_type TEXT NOT NULL,
		gift_context TEXT NOT NULL,
		granted_at TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS anticheat_reward_log_acct_time
		ON anticheat_reward_log (account_id, granted_at)`,
	`CREATE TABLE IF NOT EXISTS objective_group_claim (
		account_id INTEGER NOT NULL,
		objective_group INTEGER NOT NULL,
		period TEXT NOT NULL,
		claimed_at TEXT NOT NULL,
		PRIMARY KEY (account_id, objective_group, period)
	)`,
	`CREATE TABLE IF NOT EXISTS room_currency_award_tx (
		caller_id INTEGER NOT NULL,
		transaction_id TEXT NOT NULL,
		currency_id TEXT NOT NULL,
		recipient_id INTEGER NOT NULL,
		amount INTEGER NOT NULL,
		amount_awarded INTEGER,
		balance INTEGER,
		day TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (caller_id, transaction_id)
	)`,
	`CREATE INDEX IF NOT EXISTS room_currency_award_tx_currency_day
		ON room_currency_award_tx (currency_id, day)`,
	`CREATE TABLE IF NOT EXISTS room_consumable_award_log (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER NOT NULL,
		consumable_id TEXT NOT NULL,
		quantity INTEGER NOT NULL,
		day TEXT NOT NULL,
		created_at TEXT NOT NULL
	)`,
]

let ensured = false
export async function ensureAnticheatSchema(db: D1Database): Promise<void> {
	if (ensured) return
	for (const ddl of ANTICHEAT_SCHEMA_DDL) await db.prepare(ddl).run()
	ensured = true
}

export const utcDay = (now = new Date()): string => now.toISOString().slice(0, 10)

/**
 * Reserve one game-reward slot: global cooldown across ALL types/contexts
 * (rotating giftContext no longer farms) plus a daily cap. Atomic
 * insert-select; returns log id or null when capped.
 */
export async function claimRewardSlot(
	db: D1Database,
	accountId: number,
	rewardType: string,
	giftContext: string,
	globalCooldownMs: number,
	dailyCap = 16,
	now = new Date()
): Promise<number | null> {
	await ensureAnticheatSchema(db)
	const cooldownCutoff = new Date(now.getTime() - globalCooldownMs).toISOString()
	const dayStart = `${utcDay(now)}T00:00:00.000Z`
	const row = await db
		.prepare(
			`INSERT INTO anticheat_reward_log (account_id, reward_type, gift_context, granted_at)
			 SELECT ?1, ?2, ?3, ?4
			 WHERE NOT EXISTS (
			   SELECT 1 FROM anticheat_reward_log
			   WHERE account_id = ?1 AND granted_at > ?5
			 )
			 AND (
			   SELECT COUNT(*) FROM anticheat_reward_log
			   WHERE account_id = ?1 AND granted_at >= ?6
			 ) < ?7
			 RETURNING id`
		)
		.bind(accountId, rewardType, giftContext, now.toISOString(), cooldownCutoff, dayStart, dailyCap)
		.first<{ id: number }>()
	return row?.id ?? null
}

export async function releaseRewardSlot(db: D1Database, id: number): Promise<void> {
	await db.prepare(`DELETE FROM anticheat_reward_log WHERE id = ?1`).bind(id).run()
}

/** Challenge token payouts already made in the last hour (velocity cap). */
export async function challengePayoutsLastHour(
	db: D1Database,
	accountId: number,
	now = new Date()
): Promise<number> {
	try {
		const cutoff = new Date(now.getTime() - 60 * 60 * 1000).toISOString()
		const row = await db
			.prepare(
				`SELECT COUNT(*) AS n FROM challenge_token_claim
				 WHERE account_id = ?1 AND granted_at > ?2`
			)
			.bind(accountId, cutoff)
			.first<{ n: number }>()
		return row?.n ?? 0
	} catch {
		return 0
	}
}

/** Once-per-day objective group reward claim; cleargroup cannot delete it. */
export async function claimObjectiveGroupReward(
	db: D1Database,
	accountId: number,
	group: number,
	now = new Date()
): Promise<boolean> {
	await ensureAnticheatSchema(db)
	const row = await db
		.prepare(
			`INSERT INTO objective_group_claim (account_id, objective_group, period, claimed_at)
			 VALUES (?1, ?2, ?3, ?4)
			 ON CONFLICT (account_id, objective_group, period) DO NOTHING
			 RETURNING claimed_at`
		)
		.bind(accountId, group, utcDay(now), now.toISOString())
		.first<{ claimed_at: string }>()
	return row !== null
}

export type RoomCurrencyTxResult =
	| { kind: 'new' }
	| { kind: 'duplicate'; balance: number | null; amountAwarded: number | null }
	| { kind: 'daily-limit' }

/**
 * Idempotency + daily Limit for awardCurrency/bulk. Reserves the
 * (caller, TransactionId) row before awarding; a replay returns the stored
 * result instead of awarding twice. Positive awards count toward the
 * currency's per-day Limit (0 = unlimited, as authored).
 */
export async function reserveRoomCurrencyTx(
	db: D1Database,
	callerId: number,
	transactionId: string,
	currencyId: string,
	recipientId: number,
	amount: number,
	dailyLimit: number,
	now = new Date()
): Promise<RoomCurrencyTxResult> {
	await ensureAnticheatSchema(db)
	const day = utcDay(now)
	const row = await db
		.prepare(
			`INSERT INTO room_currency_award_tx
			   (caller_id, transaction_id, currency_id, recipient_id, amount, day, created_at)
			 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
			 WHERE ?5 <= 0 OR ?8 <= 0 OR (
			   SELECT COALESCE(SUM(MAX(amount, 0)), 0) FROM room_currency_award_tx
			   WHERE currency_id = ?3 AND day = ?6
			 ) + ?5 <= ?8
			 ON CONFLICT (caller_id, transaction_id) DO NOTHING
			 RETURNING transaction_id`
		)
		.bind(callerId, transactionId, currencyId, recipientId, amount, day, now.toISOString(), dailyLimit)
		.first<{ transaction_id: string }>()
	if (row) return { kind: 'new' }
	const existing = await db
		.prepare(
			`SELECT balance, amount_awarded FROM room_currency_award_tx
			 WHERE caller_id = ?1 AND transaction_id = ?2`
		)
		.bind(callerId, transactionId)
		.first<{ balance: number | null; amount_awarded: number | null }>()
	if (existing) {
		return { kind: 'duplicate', balance: existing.balance, amountAwarded: existing.amount_awarded }
	}
	return { kind: 'daily-limit' }
}

export async function completeRoomCurrencyTx(
	db: D1Database,
	callerId: number,
	transactionId: string,
	balance: number,
	amountAwarded: number
): Promise<void> {
	await db
		.prepare(
			`UPDATE room_currency_award_tx SET balance = ?3, amount_awarded = ?4
			 WHERE caller_id = ?1 AND transaction_id = ?2`
		)
		.bind(callerId, transactionId, balance, amountAwarded)
		.run()
}

/** Daily positive-award cap for room consumables, per account+consumable. */
export async function claimConsumableAward(
	db: D1Database,
	accountId: number,
	consumableId: string,
	quantity: number,
	dailyCap = 50,
	now = new Date()
): Promise<boolean> {
	if (quantity <= 0) return true
	await ensureAnticheatSchema(db)
	const row = await db
		.prepare(
			`INSERT INTO room_consumable_award_log (account_id, consumable_id, quantity, day, created_at)
			 SELECT ?1, ?2, ?3, ?4, ?5
			 WHERE (
			   SELECT COALESCE(SUM(quantity), 0) FROM room_consumable_award_log
			   WHERE account_id = ?1 AND consumable_id = ?2 AND day = ?4
			 ) + ?3 <= ?6
			 RETURNING id`
		)
		.bind(accountId, consumableId, quantity, utcDay(now), now.toISOString(), dailyCap)
		.first<{ id: number }>()
	return row !== null
}
