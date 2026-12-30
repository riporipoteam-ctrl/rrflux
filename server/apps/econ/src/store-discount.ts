/**
 * Operator store discount (Flux social admin → Store discounts).
 *
 * One current configuration lives in the shared `recflare` D1
 * (`store_discount`, single row id=1) so the `api` worker (admin endpoints)
 * writes exactly what the `econ` worker (storefront / purchasableitems /
 * buyItem price check, all through `applyPricePolicy`) reads. Every
 * set/clear appends a `store_discount_audit` row — who, what, when.
 *
 * Scope is `all`, one `category`, or specific `items` (PurchasableItemIds).
 * Percent is an integer 0–90; 0 (or clearing) means no admin discount.
 * Optional start/end instants bound when it is live; outside the window the
 * config is kept (so the admin page can show it) but prices are untouched.
 *
 * Lazy DDL, like loading-screens/announcements: prod schema drift has bitten
 * before, so never rely on the migration having run. The migration
 * (0028_store_discount.sql) mirrors this DDL for the record.
 */

export type StoreDiscountScope = 'all' | 'category' | 'items'

export interface StoreDiscount {
	percent: number
	scope: StoreDiscountScope
	/** Set only when scope is 'category'. One of STORE_DISCOUNT_CATEGORIES. */
	category: string | null
	/** Set only when scope is 'items'. PurchasableItemIds, deduped. */
	itemIds: number[]
	/** ISO instant the discount starts; null = immediately. */
	startsAt: string | null
	/** ISO instant the discount ends; null = until cleared. */
	endsAt: string | null
	updatedAt: string
	updatedBy: string
}

export interface StoreDiscountAuditEntry {
	id: number
	action: 'set' | 'clear'
	percent: number
	scope: StoreDiscountScope
	category: string | null
	itemIds: number[]
	startsAt: string | null
	endsAt: string | null
	actor: string
	createdAt: string
}

/**
 * Categories an admin can discount, matched against an item's GiftDrop.
 * `avatar` / `consumable` / `equipment` are what the item IS; `rarity-N`
 * is its Rarity tier (0 common … 50 legendary in the captured catalogs).
 */
export const STORE_DISCOUNT_CATEGORIES = [
	'avatar',
	'consumable',
	'equipment',
	'rarity-0',
	'rarity-10',
	'rarity-20',
	'rarity-30',
	'rarity-50',
] as const

export const MAX_STORE_DISCOUNT_PERCENT = 90
export const MAX_STORE_DISCOUNT_ITEMS = 500

interface DiscountableItem {
	PurchasableItemId: number
	GiftDrop?: {
		AvatarItemDesc?: unknown
		CustomAvatarItemId?: unknown
		ConsumableItemDesc?: unknown
		EquipmentPrefabName?: unknown
		EquipmentModificationGuid?: unknown
		Rarity?: unknown
	} | null
}

const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v !== ''

/** Whether one store item falls inside a category. */
export function itemInCategory(item: DiscountableItem, category: string): boolean {
	const drop = item.GiftDrop ?? {}
	switch (category) {
		case 'avatar':
			return nonEmpty(drop.AvatarItemDesc) || nonEmpty(drop.CustomAvatarItemId)
		case 'consumable':
			return nonEmpty(drop.ConsumableItemDesc)
		case 'equipment':
			return nonEmpty(drop.EquipmentPrefabName) || nonEmpty(drop.EquipmentModificationGuid)
		default: {
			const m = /^rarity-(-?\d+)$/.exec(category)
			return m !== null && drop.Rarity === Number(m[1])
		}
	}
}

/** Whether the config is live at `nowMs` (percent > 0 and inside its window). */
export function isStoreDiscountActive(
	discount: StoreDiscount | null | undefined,
	nowMs: number = Date.now()
): discount is StoreDiscount {
	if (!discount || discount.percent <= 0) return false
	if (discount.startsAt && Date.parse(discount.startsAt) > nowMs) return false
	if (discount.endsAt && Date.parse(discount.endsAt) <= nowMs) return false
	return true
}

/** Whether a live discount covers this item. */
export function discountCoversItem(discount: StoreDiscount, item: DiscountableItem): boolean {
	switch (discount.scope) {
		case 'all':
			return true
		case 'category':
			return discount.category !== null && itemInCategory(item, discount.category)
		case 'items':
			return discount.itemIds.includes(item.PurchasableItemId)
	}
}

/**
 * Cache-key fingerprint: every input the served catalog varies by. A set or
 * clear changes `updatedAt`, so storefront bytes/cache entries from before
 * the change are never served after it. `none` when nothing is live, so the
 * no-discount catalog keeps one stable cache entry.
 */
export function storeDiscountFingerprint(
	discount: StoreDiscount | null | undefined,
	nowMs: number = Date.now()
): string {
	if (!isStoreDiscountActive(discount, nowMs)) return 'nodiscount'
	return [
		'discount',
		discount.percent,
		discount.scope,
		discount.category ?? '',
		discount.itemIds.join(','),
		discount.startsAt ?? '',
		discount.endsAt ?? '',
		discount.updatedAt,
	].join(':')
}

export type StoreDiscountInput =
	| { ok: true; value: Omit<StoreDiscount, 'updatedAt' | 'updatedBy'> }
	| { ok: false; error: string }

function parseInstant(value: unknown, field: string): { value: string | null; error?: string } {
	if (value === undefined || value === null || value === '') return { value: null }
	if (typeof value !== 'string') return { value: null, error: `${field} must be an ISO date string` }
	const ms = Date.parse(value)
	if (!Number.isFinite(ms)) return { value: null, error: `${field} is not a valid date` }
	return { value: new Date(ms).toISOString() }
}

/**
 * Validate an admin set/preview body. Accepts camelCase and snake_case keys
 * (the admin API mixes both historically). Percent 0 is allowed and means
 * "no discount" — setting it is the same end state as clearing.
 */
export function parseStoreDiscountInput(body: unknown): StoreDiscountInput {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return { ok: false, error: 'body must be a JSON object' }
	}
	const b = body as Record<string, unknown>
	const percent = b.percent
	if (
		typeof percent !== 'number' ||
		!Number.isInteger(percent) ||
		percent < 0 ||
		percent > MAX_STORE_DISCOUNT_PERCENT
	) {
		return {
			ok: false,
			error: `percent must be an integer between 0 and ${MAX_STORE_DISCOUNT_PERCENT}`,
		}
	}
	const scope = b.scope ?? 'all'
	if (scope !== 'all' && scope !== 'category' && scope !== 'items') {
		return { ok: false, error: "scope must be 'all', 'category' or 'items'" }
	}
	let category: string | null = null
	if (scope === 'category') {
		if (
			typeof b.category !== 'string' ||
			!(STORE_DISCOUNT_CATEGORIES as readonly string[]).includes(b.category)
		) {
			return {
				ok: false,
				error: `category must be one of: ${STORE_DISCOUNT_CATEGORIES.join(', ')}`,
			}
		}
		category = b.category
	}
	let itemIds: number[] = []
	if (scope === 'items') {
		const raw = b.itemIds ?? b.item_ids
		if (!Array.isArray(raw) || raw.length === 0) {
			return { ok: false, error: 'itemIds must be a non-empty array of item ids' }
		}
		if (raw.length > MAX_STORE_DISCOUNT_ITEMS) {
			return { ok: false, error: `itemIds is capped at ${MAX_STORE_DISCOUNT_ITEMS} ids` }
		}
		for (const id of raw) {
			if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
				return { ok: false, error: 'itemIds must all be positive integers' }
			}
		}
		itemIds = [...new Set(raw as number[])]
	}
	const starts = parseInstant(b.startsAt ?? b.starts_at, 'startsAt')
	if (starts.error) return { ok: false, error: starts.error }
	const ends = parseInstant(b.endsAt ?? b.ends_at, 'endsAt')
	if (ends.error) return { ok: false, error: ends.error }
	if (starts.value && ends.value && Date.parse(ends.value) <= Date.parse(starts.value)) {
		return { ok: false, error: 'endsAt must be after startsAt' }
	}
	return {
		ok: true,
		value: { percent, scope, category, itemIds, startsAt: starts.value, endsAt: ends.value },
	}
}

// ---------------------------------------------------------------------------
// D1 storage
// ---------------------------------------------------------------------------

const DDL = [
	`CREATE TABLE IF NOT EXISTS store_discount (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		percent INTEGER NOT NULL,
		scope TEXT NOT NULL,
		category TEXT,
		item_ids TEXT NOT NULL DEFAULT '[]',
		starts_at TEXT,
		ends_at TEXT,
		updated_at TEXT NOT NULL,
		updated_by TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS store_discount_audit (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		action TEXT NOT NULL,
		percent INTEGER NOT NULL,
		scope TEXT NOT NULL,
		category TEXT,
		item_ids TEXT NOT NULL DEFAULT '[]',
		starts_at TEXT,
		ends_at TEXT,
		actor TEXT NOT NULL,
		created_at TEXT NOT NULL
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
export function resetStoreDiscountTableCache(): void {
	tablesReady = null
	discountMemo = null
}

interface DiscountRow {
	percent: number
	scope: string
	category: string | null
	item_ids: string
	starts_at: string | null
	ends_at: string | null
	updated_at: string
	updated_by: string
}

function parseItemIds(raw: string): number[] {
	try {
		const parsed = JSON.parse(raw) as unknown
		return Array.isArray(parsed)
			? parsed.filter((id): id is number => typeof id === 'number' && Number.isInteger(id))
			: []
	} catch {
		return []
	}
}

function rowToDiscount(row: DiscountRow): StoreDiscount {
	return {
		percent: row.percent,
		scope: (row.scope === 'category' || row.scope === 'items' ? row.scope : 'all') as StoreDiscountScope,
		category: row.category,
		itemIds: parseItemIds(row.item_ids),
		startsAt: row.starts_at,
		endsAt: row.ends_at,
		updatedAt: row.updated_at,
		updatedBy: row.updated_by,
	}
}

/** The stored config, live or not. Null when none was ever set / cleared. */
export async function getStoreDiscount(db: D1Database): Promise<StoreDiscount | null> {
	await ensureTables(db)
	const row = await db
		.prepare(
			'SELECT percent, scope, category, item_ids, starts_at, ends_at, updated_at, updated_by FROM store_discount WHERE id = 1'
		)
		.first<DiscountRow>()
	return row ? rowToDiscount(row) : null
}

// The storefront path reads the discount on every catalog load; a short
// in-isolate memo keeps that off D1. 5s bounds how long a set/clear (written
// by the api worker, a different isolate) takes to reach prices.
const DISCOUNT_MEMO_MS = 5_000
let discountMemo: { value: StoreDiscount | null; expiresAt: number } | null = null

/** Memoized read for the hot storefront path. Fail-open: a D1 error serves
 *  undiscounted prices rather than taking the store down. */
export async function getStoreDiscountCached(db: D1Database): Promise<StoreDiscount | null> {
	const now = Date.now()
	if (discountMemo && discountMemo.expiresAt > now) return discountMemo.value
	try {
		const value = await getStoreDiscount(db)
		discountMemo = { value, expiresAt: now + DISCOUNT_MEMO_MS }
		return value
	} catch {
		return discountMemo?.value ?? null
	}
}

async function writeAudit(
	db: D1Database,
	action: 'set' | 'clear',
	discount: Omit<StoreDiscount, 'updatedAt' | 'updatedBy'>,
	actor: string,
	nowIso: string
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO store_discount_audit
				(action, percent, scope, category, item_ids, starts_at, ends_at, actor, created_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
		)
		.bind(
			action,
			discount.percent,
			discount.scope,
			discount.category,
			JSON.stringify(discount.itemIds),
			discount.startsAt,
			discount.endsAt,
			actor,
			nowIso
		)
		.run()
}

/** Replace the current config (idempotent: same body, same end state) + audit. */
export async function setStoreDiscount(
	db: D1Database,
	input: Omit<StoreDiscount, 'updatedAt' | 'updatedBy'>,
	actor: string
): Promise<StoreDiscount> {
	await ensureTables(db)
	const nowIso = new Date().toISOString()
	await db
		.prepare(
			`INSERT INTO store_discount
				(id, percent, scope, category, item_ids, starts_at, ends_at, updated_at, updated_by)
			 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
			 ON CONFLICT(id) DO UPDATE SET
				percent = excluded.percent, scope = excluded.scope, category = excluded.category,
				item_ids = excluded.item_ids, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
				updated_at = excluded.updated_at, updated_by = excluded.updated_by`
		)
		.bind(
			input.percent,
			input.scope,
			input.category,
			JSON.stringify(input.itemIds),
			input.startsAt,
			input.endsAt,
			nowIso,
			actor
		)
		.run()
	await writeAudit(db, 'set', input, actor, nowIso)
	discountMemo = null
	return { ...input, updatedAt: nowIso, updatedBy: actor }
}

/** Remove the config. Idempotent: clearing with nothing set still succeeds. */
export async function clearStoreDiscount(
	db: D1Database,
	actor: string
): Promise<{ cleared: boolean; previous: StoreDiscount | null }> {
	await ensureTables(db)
	const previous = await getStoreDiscount(db)
	const nowIso = new Date().toISOString()
	await db.prepare('DELETE FROM store_discount WHERE id = 1').run()
	await writeAudit(
		db,
		'clear',
		previous ?? {
			percent: 0,
			scope: 'all',
			category: null,
			itemIds: [],
			startsAt: null,
			endsAt: null,
		},
		actor,
		nowIso
	)
	discountMemo = null
	return { cleared: previous !== null, previous }
}

/** Newest-first audit trail for the admin page. */
export async function listStoreDiscountAudit(
	db: D1Database,
	limit = 20
): Promise<StoreDiscountAuditEntry[]> {
	await ensureTables(db)
	const { results } = await db
		.prepare(
			`SELECT id, action, percent, scope, category, item_ids, starts_at, ends_at, actor, created_at
			 FROM store_discount_audit ORDER BY id DESC LIMIT ?1`
		)
		.bind(Math.min(Math.max(limit, 1), 100))
		.all<{
			id: number
			action: string
			percent: number
			scope: string
			category: string | null
			item_ids: string
			starts_at: string | null
			ends_at: string | null
			actor: string
			created_at: string
		}>()
	return (results ?? []).map((row) => ({
		id: row.id,
		action: row.action === 'clear' ? 'clear' : 'set',
		percent: row.percent,
		scope: (row.scope === 'category' || row.scope === 'items'
			? row.scope
			: 'all') as StoreDiscountScope,
		category: row.category,
		itemIds: parseItemIds(row.item_ids),
		startsAt: row.starts_at,
		endsAt: row.ends_at,
		actor: row.actor,
		createdAt: row.created_at,
	}))
}
