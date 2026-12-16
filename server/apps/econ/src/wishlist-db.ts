/**
 * Item wishlists on the shared `recflare` D1 database — one row per
 * (account, item). The econ worker owns the table (migration
 * 0027_item_wishlist.sql); the DDL below mirrors it and also builds the table
 * in tests / on first use (lazy, like challenge_token_claim).
 *
 * The client posts whatever id vocabulary the store tile had (AvatarItemId,
 * PurchasableItemId, GiftDropId, CustomAvatarItemId, …) as a form. The exact
 * captured DTO shape is unknown, so the whole posted field set is stored as
 * JSON and served back verbatim on the wishlist reads — the client gets back
 * exactly the ids it sent, which is what it needs to render the tile and mark
 * store items as already wished for. `item_key` is the dedupe key derived
 * from whichever id field was present.
 */

export const ITEM_WISHLIST_SCHEMA_DDL: string[] = [
	`CREATE TABLE IF NOT EXISTS item_wishlist (
		account_id INTEGER NOT NULL,
		item_key TEXT NOT NULL,
		payload TEXT NOT NULL,
		created_at TEXT NOT NULL,
		PRIMARY KEY (account_id, item_key)
	)`,
]

/** Id fields the client may name an item by, in preference order for the dedupe key. */
const ID_FIELDS = [
	'CustomAvatarItemId',
	'AvatarItemId',
	'PurchasableItemId',
	'GiftDropId',
	'ItemId',
	'ConsumableItemDesc',
	'AvatarItemDesc',
	'EquipmentPrefabName',
] as const

/** Dedupe key for a posted wishlist item, or null when it names no item at all. */
export function wishlistItemKey(fields: Record<string, unknown>): string | null {
	for (const field of ID_FIELDS) {
		const value = fields[field]
		if (typeof value === 'string' && value.trim() !== '') return `${field}:${value.trim()}`
		if (typeof value === 'number' && Number.isFinite(value)) return `${field}:${value}`
	}
	const entries = Object.entries(fields).filter(([, v]) => v !== '' && v != null)
	if (entries.length > 0) return `raw:${JSON.stringify(entries.sort())}`
	return null
}

// DDL ran before EVERY wishlist read/write — an extra serial D1 round trip on
// the store page's wishlist check, forever, for a table migration 0027 already
// creates. Run it once per DB binding per isolate (WeakSet keyed by the
// binding object, so tests handing in a fresh fake DB still get their table).
const ensuredDbs = new WeakSet<object>()
async function ensureTable(db: D1Database): Promise<void> {
	if (ensuredDbs.has(db)) return
	for (const ddl of ITEM_WISHLIST_SCHEMA_DDL) await db.prepare(ddl).run()
	ensuredDbs.add(db)
}

/** Add (or refresh) one wishlist entry. Returns the stored entry. */
export async function addToWishlist(
	db: D1Database,
	accountId: number,
	fields: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
	const key = wishlistItemKey(fields)
	if (key === null) return null
	await ensureTable(db)
	const entry = { ...fields, AccountId: accountId }
	await db
		.prepare(
			`INSERT INTO item_wishlist (account_id, item_key, payload, created_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(account_id, item_key) DO UPDATE SET payload = excluded.payload`
		)
		.bind(accountId, key, JSON.stringify(entry), new Date().toISOString())
		.run()
	return entry
}

/** Remove one wishlist entry. True when a row was deleted. */
export async function removeFromWishlist(
	db: D1Database,
	accountId: number,
	fields: Record<string, unknown>
): Promise<boolean> {
	const key = wishlistItemKey(fields)
	if (key === null) return false
	await ensureTable(db)
	const res = await db
		.prepare(`DELETE FROM item_wishlist WHERE account_id = ? AND item_key = ?`)
		.bind(accountId, key)
		.run()
	return (res.meta?.changes ?? 0) > 0
}

/** One account's wishlist entries, oldest first, as posted. */
export async function getWishlist(
	db: D1Database,
	accountId: number
): Promise<Array<Record<string, unknown>>> {
	await ensureTable(db)
	const { results } = await db
		.prepare(
			`SELECT payload FROM item_wishlist WHERE account_id = ? ORDER BY created_at, item_key`
		)
		.bind(accountId)
		.all<{ payload: string }>()
	return results.flatMap((row) => {
		try {
			const parsed = JSON.parse(row.payload) as unknown
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? [parsed as Record<string, unknown>]
				: []
		} catch {
			return []
		}
	})
}

/** Which of `accountIds` have the named item on their wishlist. */
export async function isOnWishlistBulk(
	db: D1Database,
	accountIds: number[],
	fields: Record<string, unknown>
): Promise<Array<{ AccountId: number; IsOnWishlist: boolean }>> {
	const key = wishlistItemKey(fields)
	await ensureTable(db)
	if (key === null || accountIds.length === 0) {
		return accountIds.map((AccountId) => ({ AccountId, IsOnWishlist: false }))
	}
	// Chunked under the D1 100-bind cap (key spends one): a long account list
	// used to 500 the whole bulk check.
	const has = new Set<number>()
	const unique = [...new Set(accountIds)]
	for (let i = 0; i < unique.length; i += 99) {
		const chunk = unique.slice(i, i + 99)
		const placeholders = chunk.map(() => '?').join(',')
		const { results } = await db
			.prepare(
				`SELECT account_id FROM item_wishlist WHERE item_key = ? AND account_id IN (${placeholders})`
			)
			.bind(key, ...chunk)
			.all<{ account_id: number }>()
		for (const r of results) has.add(r.account_id)
	}
	return accountIds.map((AccountId) => ({ AccountId, IsOnWishlist: has.has(AccountId) }))
}
