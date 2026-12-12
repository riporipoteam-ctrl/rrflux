/**
 * Owned consumables on the shared `recflare` D1 database — the consumable items a
 * player has bought from a storefront (e.g. a "Supreme Pizza"). One row per granted
 * instance: unlike avatar items (own-once, keyed by their desc), consumables stack, so
 * each purchase inserts a fresh row carrying its own id, count and created_at.
 *
 * Granted at purchase time (`POST /api/storefronts/v2/buyItem`, when the gift-drop
 * carries a `ConsumableItemDesc`) and read back by `GET /api/consumables/v2/getUnlocked`,
 * which groups a player's rows by `consumable_item_desc` into the client's unlocked-
 * consumable DTO — its `Ids`/`CreatedAts` are these per-instance columns and `Count`
 * their sum.
 *
 * This worker (`econ`) owns the table and its migration — see apps/econ/migrations/
 * 0005_consumable.sql.
 */

/** Schema DDL (mirror of migrations 0005_consumable.sql) — also builds the table in tests. */
export const CONSUMABLE_SCHEMA_DDL: string[] = [
	`CREATE TABLE IF NOT EXISTS consumable (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER NOT NULL,
		consumable_item_desc TEXT NOT NULL,
		count INTEGER NOT NULL,
		created_at TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS idx_consumable_account ON consumable (account_id)`,
]

export const ROOM_BOOST_DESC = 'wH7shWdU0E6xpw0d60ZdtA'

/** How long one Room Boost keeps a room boosted in discovery ranking. */
export const ROOM_BOOST_DURATION_SECONDS = 24 * 60 * 60
/** Tokens the room's creator earns per boost someone else applies. */
export const ROOM_BOOST_OWNER_REWARD_TOKENS = 50

/** Room boost badge tier from lifetime BoostCount: 0 none, then 1/10/50/100. */
export function roomBoostBadgeTier(boostCount: number): number {
	if (boostCount >= 100) return 4
	if (boostCount >= 50) return 3
	if (boostCount >= 10) return 2
	if (boostCount >= 1) return 1
	return 0
}

/** Spend boosts only when their owner has a live room to credit. D1 batches
 * serialize the room credit and inventory decrement as one transaction.
 * Applying a boost stamps `BoostExpiresAt` (ranking reads it), bumps the
 * lifetime `BoostCount`, and derives `BoostBadgeTier` for the owner. */
export async function consumeRoomBoost(db: D1Database, accountId: number, id: number, count: number): Promise<(ConsumeResult & { roomId: number; creatorAccountId: number | null; boostCount: number; boostBadgeTier: number }) | null> {
	if (!Number.isSafeInteger(count) || count <= 0) return null
	const now = Math.floor(Date.now() / 1000)
	const expiresAt = new Date((now + ROOM_BOOST_DURATION_SECONDS * count) * 1000).toISOString()
	const eligible = `FROM consumable c JOIN presence p ON p.account_id = c.account_id
	 JOIN room r ON r.room_id = p.room_id
	 WHERE c.id = ?1 AND c.account_id = ?2 AND c.consumable_item_desc = ?3
	 AND c.count >= ?4 AND p.expires_at > ?5`
	const bind = (sql: string) => db.prepare(sql).bind(id, accountId, ROOM_BOOST_DESC, count, now)
	const result = await db.batch([
		bind(`SELECT c.count, c.created_at, r.room_id,
		 CAST(json_extract(r.data, '$.CreatorAccountId') AS INTEGER) AS creator_account_id,
		 MAX(0, CAST(COALESCE(json_extract(r.data, '$.BoostCount'), 0) AS INTEGER)) AS boost_count
		 ${eligible}`),
		db.prepare(`UPDATE room SET data = json_set(data,
			 '$.BoostCount', MAX(0, CAST(COALESCE(json_extract(data, '$.BoostCount'), 0) AS INTEGER)) + ?4,
			 '$.BoostExpiresAt', ?6,
			 '$.BoostBadgeTier', CASE
			   WHEN MAX(0, CAST(COALESCE(json_extract(data, '$.BoostCount'), 0) AS INTEGER)) + ?4 >= 100 THEN 4
			   WHEN MAX(0, CAST(COALESCE(json_extract(data, '$.BoostCount'), 0) AS INTEGER)) + ?4 >= 50 THEN 3
			   WHEN MAX(0, CAST(COALESCE(json_extract(data, '$.BoostCount'), 0) AS INTEGER)) + ?4 >= 10 THEN 2
			   ELSE 1 END)
		 WHERE room_id IN (SELECT r.room_id ${eligible})`)
			.bind(id, accountId, ROOM_BOOST_DESC, count, now, expiresAt),
		bind(`UPDATE consumable SET count = count - ?4 WHERE id = ?1 AND account_id = ?2
		 AND id IN (SELECT c.id ${eligible})`),
		db.prepare('DELETE FROM consumable WHERE id = ?1 AND account_id = ?2 AND count = 0').bind(id, accountId),
		db.prepare('SELECT count FROM consumable WHERE id = ?1 AND account_id = ?2').bind(id, accountId),
	])
	const before = result[0].results[0] as { count: number; created_at: string; room_id: number; creator_account_id: number | null; boost_count: number } | undefined
	if (!before) return null
	const after = result[4].results[0] as { count: number } | undefined
	const boostCount = before.boost_count + count
	return { id, consumableItemDesc: ROOM_BOOST_DESC, createdAt: before.created_at,
		previousCount: before.count, remaining: after?.count ?? 0, roomId: before.room_id,
		creatorAccountId: before.creator_account_id, boostCount,
		boostBadgeTier: roomBoostBadgeTier(boostCount) }
}

/**
 * An unlocked consumable as `/api/consumables/v2/getUnlocked` serves it: one entry per
 * distinct `ConsumableItemDesc`, aggregating every instance the player owns. `Ids` and
 * `CreatedAts` line up per instance; `Count`/`InitialCount` are the summed quantity (no
 * consumption is tracked yet, so they stay equal). The activation fields are inert
 * defaults until timed consumables exist.
 */
export interface UnlockedConsumable {
	Ids: number[]
	CreatedAts: string[]
	ConsumableItemDesc: string
	Count: number
	InitialCount: number
	IsActive: boolean
	ActiveDurationMinutes: number
	IsTransferable: boolean
}

/**
 * Grant `count` of a consumable to a player as a new owned instance (they stack).
 * Returns the new row's id — the consumable mapping id the client keys on.
 */
export async function grantConsumable(
	db: D1Database,
	accountId: number,
	consumableItemDesc: string,
	count: number
): Promise<number> {
	const stmt = grantConsumableStatement(consumableItemDesc, count)
	const row = await db.prepare(stmt.sql).bind(accountId, ...stmt.params).first<{ id: number }>()
	return row?.id ?? 0
}

/**
 * The INSERT a gift-box open uses to grant the box's stored consumable. Identical
 * to {@link grantConsumable}: every grant is its own stacked row. The returned
 * `id` is the new row's, for the ConsumableMappingAdded notification.
 */
export function grantConsumableStatement(
	consumableItemDesc: string,
	count: number
): { sql: string; params: unknown[] } {
	return {
		sql: `INSERT INTO consumable (account_id, consumable_item_desc, count, created_at)
		VALUES (?1, ?2, ?3, ?4) RETURNING id`,
		params: [consumableItemDesc, count, new Date().toISOString()],
	}
}

/** A player's total owned count of a consumable, summed across its stacked instances. */
export async function countConsumable(
	db: D1Database,
	accountId: number,
	consumableItemDesc: string
): Promise<number> {
	const row = await db
		.prepare(
			'SELECT COALESCE(SUM(count), 0) AS total FROM consumable WHERE account_id = ?1 AND consumable_item_desc = ?2'
		)
		.bind(accountId, consumableItemDesc)
		.first<{ total: number }>()
	return row?.total ?? 0
}

/** The outcome of consuming an instance — its identity plus the resulting count. */
export interface ConsumeResult {
	id: number
	consumableItemDesc: string
	createdAt: string
	/** The instance's count before this consumption. */
	previousCount: number
	/** The count left after consuming (0 when the row was deleted). */
	remaining: number
}

/**
 * Consume `deltaCount` from one owned consumable instance, by row `id` and scoped to
 * its owner (so a player can only consume their own). Reduces that instance's `count`;
 * once it would reach zero (or below) the row is deleted entirely. Returns the
 * instance's details plus the resulting count, or null when the row didn't exist /
 * isn't the caller's.
 */
export async function consumeConsumable(
	db: D1Database,
	accountId: number,
	id: number,
	deltaCount: number
): Promise<ConsumeResult | null> {
	// Keep the read, decrement, zero-row cleanup, and read-back in one D1 batch.
	// Separate calls let two rapid uses read the same count and both report a
	// successful consumption, leaving the client inventory out of sync.
	const select = () =>
		db
			.prepare(
				'SELECT consumable_item_desc, count, created_at FROM consumable WHERE id = ?1 AND account_id = ?2'
			)
			.bind(id, accountId)
	const [before, , , after] = await db.batch<{
		consumable_item_desc: string
		count: number
		created_at: string
	}>([
		select(),
		db
			.prepare('UPDATE consumable SET count = count - ?3 WHERE id = ?1 AND account_id = ?2')
			.bind(id, accountId, deltaCount),
		db
			.prepare('DELETE FROM consumable WHERE id = ?1 AND account_id = ?2 AND count <= 0')
			.bind(id, accountId),
		select(),
	])
	const row = before.results[0]
	if (row === undefined) return null
	const remaining = after.results[0]?.count ?? 0
	return {
		id,
		consumableItemDesc: row.consumable_item_desc,
		createdAt: row.created_at,
		previousCount: row.count,
		remaining: Math.max(remaining, 0),
	}
}

interface ConsumableRow {
	id: number
	consumable_item_desc: string
	count: number
	created_at: string
}

/**
 * Every consumable a player owns, grouped by item into the unlocked-consumable DTO.
 * Rows are read oldest-first so each group's `Ids`/`CreatedAts` are in purchase order.
 */
export async function getConsumables(
	db: D1Database,
	accountId: number
): Promise<UnlockedConsumable[]> {
	const { results } = await db
		.prepare(
			`SELECT id, consumable_item_desc, count, created_at
			 FROM consumable WHERE account_id = ?1 ORDER BY id`
		)
		.bind(accountId)
		.all<ConsumableRow>()

	const byDesc = new Map<string, UnlockedConsumable>()
	for (const r of results) {
		const existing = byDesc.get(r.consumable_item_desc)
		if (existing === undefined) {
			byDesc.set(r.consumable_item_desc, {
				Ids: [r.id],
				CreatedAts: [r.created_at],
				ConsumableItemDesc: r.consumable_item_desc,
				Count: r.count,
				InitialCount: r.count,
				IsActive: false,
				ActiveDurationMinutes: 0,
				IsTransferable: false,
			})
		} else {
			existing.Ids.push(r.id)
			existing.CreatedAts.push(r.created_at)
			existing.Count += r.count
			existing.InitialCount += r.count
		}
	}
	return [...byDesc.values()]
}
