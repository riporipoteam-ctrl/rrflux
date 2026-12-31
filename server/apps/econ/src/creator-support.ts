/**
 * Support a verified creator (the influencer partner program).
 *
 * A player supports ONE verified creator at a time for 45 days (renewing
 * restarts the 45 days, switching creator replaces the previous support).
 * While the support is live, every store purchase the supporter pays for in
 * RecCenterTokens pays the creator 7.5% of the tokens spent, minted as a
 * bonus — the buyer pays the normal price, nothing is taken from them or
 * from a custom item's seller. 7.5% / 45 days are the program's published
 * rates (the in-game Support UI says the same).
 *
 * Storage is lazy-DDL on the shared `recflare` D1, like store-discount.ts:
 *  - `creator_support` — the live support, one row per supporter.
 *  - `creator_support_audit` — every support / renew / switch / remove.
 *  - `creator_support_payouts` — one row per purchase that earned a share,
 *    keyed by a UNIQUE purchase key. The payout row and the balance credit
 *    land in ONE D1 batch, and the credit only fires while the row is
 *    uncredited, so replaying a purchase key can never pay twice.
 */

import { ensureStartingBalances } from './balance-db'

/** How long one support (or renewal) lasts. */
export const CREATOR_SUPPORT_DAYS = 45

/** The creator's share of a supporter's token spend, in basis points (7.5%). */
export const CREATOR_SUPPORT_SHARE_BPS = 750

const DAY_MS = 24 * 60 * 60 * 1000

/** 7.5% of a token spend, floored — never rounds a share up past 7.5%. */
export function creatorSupportShare(grossTokens: number): number {
	if (!Number.isInteger(grossTokens) || grossTokens <= 0) return 0
	return Math.floor((grossTokens * CREATOR_SUPPORT_SHARE_BPS) / 10_000)
}

export interface CreatorSupport {
	supporterAccountId: number
	creatorAccountId: number
	supportedAt: string
	expiresAt: string
}

const DDL = [
	`CREATE TABLE IF NOT EXISTS creator_support (
		supporter_account_id INTEGER PRIMARY KEY,
		creator_account_id INTEGER NOT NULL,
		supported_at TEXT NOT NULL,
		expires_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS creator_support_audit (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		action TEXT NOT NULL,
		supporter_account_id INTEGER NOT NULL,
		creator_account_id INTEGER,
		expires_at TEXT,
		created_at TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS creator_support_payouts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		purchase_key TEXT NOT NULL UNIQUE,
		supporter_account_id INTEGER NOT NULL,
		creator_account_id INTEGER NOT NULL,
		currency_type INTEGER NOT NULL,
		gross_tokens INTEGER NOT NULL,
		share_tokens INTEGER NOT NULL,
		share_bps INTEGER NOT NULL,
		source TEXT NOT NULL,
		item_ref TEXT,
		created_at TEXT NOT NULL,
		credited_at TEXT
	)`,
]

// Once per isolate; failure clears the memo so the next call retries.
let tablesReady: Promise<void> | null = null

function ensureTables(db: D1Database): Promise<void> {
	if (tablesReady === null) {
		tablesReady = (async () => {
			for (const sql of DDL) await db.prepare(sql).run()
		})().catch((err: unknown) => {
			tablesReady = null
			throw err
		})
	}
	return tablesReady
}

/** Test hook: forget that the tables were created (fresh DB per test file). */
export function resetCreatorSupportTableCache(): void {
	tablesReady = null
}

interface SupportRow {
	supporter_account_id: number
	creator_account_id: number
	supported_at: string
	expires_at: string
}

const rowToSupport = (row: SupportRow): CreatorSupport => ({
	supporterAccountId: row.supporter_account_id,
	creatorAccountId: row.creator_account_id,
	supportedAt: row.supported_at,
	expiresAt: row.expires_at,
})

/**
 * The supporter's live support, or null when they support nobody or the
 * 45 days have run out. Expired rows are left in place (the audit keeps the
 * history; a renewal overwrites the row).
 */
export async function getActiveCreatorSupport(
	db: D1Database,
	supporterAccountId: number,
	nowMs: number = Date.now()
): Promise<CreatorSupport | null> {
	await ensureTables(db)
	const row = await db
		.prepare(
			`SELECT supporter_account_id, creator_account_id, supported_at, expires_at
			 FROM creator_support WHERE supporter_account_id = ?1`
		)
		.bind(supporterAccountId)
		.first<SupportRow>()
	if (!row) return null
	return Date.parse(row.expires_at) > nowMs ? rowToSupport(row) : null
}

/**
 * Start / renew / switch support: one row per supporter, expiry always
 * now + 45 days, audit row in the same batch. Caller validates that the
 * creator exists, is verified, and is not the supporter.
 */
export async function setCreatorSupport(
	db: D1Database,
	supporterAccountId: number,
	creatorAccountId: number,
	nowMs: number = Date.now()
): Promise<CreatorSupport> {
	await ensureTables(db)
	const nowIso = new Date(nowMs).toISOString()
	const expiresAt = new Date(nowMs + CREATOR_SUPPORT_DAYS * DAY_MS).toISOString()
	await db.batch([
		db
			.prepare(
				`INSERT INTO creator_support
					(supporter_account_id, creator_account_id, supported_at, expires_at, updated_at)
				 VALUES (?1, ?2, ?3, ?4, ?3)
				 ON CONFLICT(supporter_account_id) DO UPDATE SET
					creator_account_id = excluded.creator_account_id,
					supported_at = excluded.supported_at,
					expires_at = excluded.expires_at,
					updated_at = excluded.updated_at`
			)
			.bind(supporterAccountId, creatorAccountId, nowIso, expiresAt),
		db
			.prepare(
				`INSERT INTO creator_support_audit
					(action, supporter_account_id, creator_account_id, expires_at, created_at)
				 VALUES ('support', ?1, ?2, ?3, ?4)`
			)
			.bind(supporterAccountId, creatorAccountId, expiresAt, nowIso),
	])
	return { supporterAccountId, creatorAccountId, supportedAt: nowIso, expiresAt }
}

/** Remove support. Idempotent: removing with nothing set still succeeds. */
export async function removeCreatorSupport(
	db: D1Database,
	supporterAccountId: number,
	nowMs: number = Date.now()
): Promise<{ removed: boolean; previousCreatorAccountId: number | null }> {
	await ensureTables(db)
	const previous = await getActiveCreatorSupport(db, supporterAccountId, nowMs)
	const nowIso = new Date(nowMs).toISOString()
	await db.batch([
		db
			.prepare('DELETE FROM creator_support WHERE supporter_account_id = ?1')
			.bind(supporterAccountId),
		db
			.prepare(
				`INSERT INTO creator_support_audit
					(action, supporter_account_id, creator_account_id, expires_at, created_at)
				 VALUES ('remove', ?1, ?2, NULL, ?3)`
			)
			.bind(supporterAccountId, previous?.creatorAccountId ?? null, nowIso),
	])
	return {
		removed: previous !== null,
		previousCreatorAccountId: previous?.creatorAccountId ?? null,
	}
}

export interface CreatorSupportPayout {
	/** False when this purchase key was already paid (replay — nothing moved). */
	applied: boolean
	creatorAccountId: number
	grossTokens: number
	shareTokens: number
	/** The creator's resulting token balance, when a credit landed. */
	creatorBalance: number | null
}

/**
 * Pay the supported creator their 7.5% for ONE purchase, exactly once per
 * `purchaseKey`. Returns null when there is nothing to pay: no live support,
 * the creator is the buyer, or the spend was not positive.
 *
 * The caller checks the creator is still verified — an unverified creator
 * earns nothing, and that decision belongs with the account read.
 *
 * Atomicity: the payout INSERT (UNIQUE purchase_key), the balance credit
 * (guarded on the row still being uncredited) and the credited stamp are
 * one D1 batch. A replay inserts nothing, the guard sees `credited_at`
 * already set, and no second credit fires.
 */
export async function payCreatorSupportShare(
	db: D1Database,
	input: {
		purchaseKey: string
		supporterAccountId: number
		creatorAccountId: number
		currencyType: number
		grossTokens: number
		source: string
		itemRef?: string | null
		startingTokens: number
		nowMs?: number
	}
): Promise<CreatorSupportPayout | null> {
	const {
		purchaseKey,
		supporterAccountId,
		creatorAccountId,
		currencyType,
		grossTokens,
		source,
		startingTokens,
	} = input
	if (creatorAccountId === supporterAccountId) return null
	if (!Number.isInteger(grossTokens) || grossTokens <= 0) return null
	const shareTokens = creatorSupportShare(grossTokens)
	const nowIso = new Date(input.nowMs ?? Date.now()).toISOString()

	await ensureTables(db)
	// Seed the creator's signup grant BEFORE crediting: the credit upserts
	// the balance row, and a creator who never touched their balance would
	// otherwise lose their starting tokens forever.
	await ensureStartingBalances(db, creatorAccountId, startingTokens)

	const results = await db.batch([
		db
			.prepare(
				`INSERT OR IGNORE INTO creator_support_payouts
					(purchase_key, supporter_account_id, creator_account_id, currency_type,
					 gross_tokens, share_tokens, share_bps, source, item_ref, created_at, credited_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL)`
			)
			.bind(
				purchaseKey,
				supporterAccountId,
				creatorAccountId,
				currencyType,
				grossTokens,
				shareTokens,
				CREATOR_SUPPORT_SHARE_BPS,
				source,
				input.itemRef ?? null,
				nowIso
			),
		// Credit only while THIS purchase's row is uncredited. On a replay
		// the row exists with credited_at set, the SELECT yields nothing,
		// and the upsert never runs. A zero share (tiny spend) inserts the
		// audit row but moves no tokens.
		db
			.prepare(
				`INSERT INTO balance (account_id, currency_type, amount)
				 SELECT creator_account_id, currency_type, share_tokens
				 FROM creator_support_payouts
				 WHERE purchase_key = ?1 AND credited_at IS NULL AND share_tokens > 0
				 ON CONFLICT (account_id, currency_type)
				 DO UPDATE SET amount = amount + excluded.amount`
			)
			.bind(purchaseKey),
		db
			.prepare(
				`UPDATE creator_support_payouts SET credited_at = ?2
				 WHERE purchase_key = ?1 AND credited_at IS NULL`
			)
			.bind(purchaseKey, nowIso),
	])
	const applied = (results[0]?.meta.changes ?? 0) > 0

	let creatorBalance: number | null = null
	if (applied && shareTokens > 0) {
		const row = await db
			.prepare('SELECT amount FROM balance WHERE account_id = ?1 AND currency_type = ?2')
			.bind(creatorAccountId, currencyType)
			.first<{ amount: number }>()
		creatorBalance = row?.amount ?? null
	}
	return { applied, creatorAccountId, grossTokens, shareTokens, creatorBalance }
}
