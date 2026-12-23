import { ensureAnnouncementTable } from './announcements-db'

/**
 * Cloudflare side of VM ⇄ CF outbox replication (vm-server/CF-REPLICATION.md).
 * Mirrors vm-server/replication.mjs: same event schema, allowlist, LWW
 * (version, origin) ordering, tombstones, dedupe, deferred/conflict
 * statuses, and no echo (applied events are never re-enqueued).
 *
 * Where applied entities land on CF — mapped to the real shared `recflare`
 * D1 schema as far as is safe from this worker:
 *
 * - `announcement` → the real `announcement` table (owned by this worker,
 *   `announcement_id` UNIQUE, already the Official-tab surface). Target
 *   replication ids are mapped to CF account ids where a mapping exists;
 *   unmapped targets are dropped, and if NONE map the row is written with
 *   target `[-1]` (visible to nobody) rather than widening a targeted
 *   announcement into a broadcast. A later re-upsert after linking fixes it.
 * - Everything else → dedicated `replicated_*` tables. The real `accounts`
 *   and `rooms` tables are JSON-blob stores owned by the auth/accounts and
 *   rooms workers (generated columns over `data`, worker-owned id
 *   allocation and blob shape); `message`/`message_thread` belong to the
 *   chat worker and key rows by CF account id. Writing profile shadows or
 *   rooms into those from here could collide ids or corrupt blob shape, so
 *   replicated rows live in shadow tables keyed by replication id until the
 *   owning workers adopt them.
 * - Profile shadow mapping: `replicated_accounts.cf_account_id` is the link
 *   to a real CF account. It stays NULL on apply — a username match with an
 *   existing CF account is a `conflict` (per spec), never an auto-link,
 *   because same username does not prove same person. Linking is a future
 *   deliberate step (manual merge / credential-sync decision); until then a
 *   replicated account is a profile shadow that cannot log in on CF, and
 *   cross-references to CF-origin rows (`cf:<id>`) resolve against the real
 *   tables read-only so deferred checks stay correct.
 *
 * NEVER replicated (allowlist is the enforcement): econ/balance/wallet/
 * currency/purchases, password hashes, sessions/tokens, presence,
 * client-commands. Payloads carrying credential-shaped keys are rejected
 * even under an allowed entity.
 *
 * Enqueue side: `enqueueReplicationEvent` is the CF outbox writer for write
 * routes to call in the same D1 batch as their write. No CF write route
 * calls it yet — wiring the routes that mutate the eight entities is the
 * separate audit job named in CF-REPLICATION.md, so the CF outbox stays
 * empty (and the reverse relay inert) until that lands.
 */

export const REPLICATED_ENTITIES: Record<string, readonly string[]> = {
	account: ['upsert'],
	settings: ['set'],
	room: ['upsert'],
	room_favorite: ['set'],
	chat_thread: ['upsert'],
	chat_message: ['append'],
	wishlist_item: ['set'],
	announcement: ['upsert', 'delete'],
}
const APPEND_ONLY = new Set(['chat_message'])
const MAX_PAYLOAD_BYTES = 65_536
const CREDENTIAL_KEY = /pass(word|_?hash)?|secret|token|credential/i

export interface ReplicationEvent {
	entity: string
	entityId: string
	op: string
	payload: Record<string, unknown>
	version: number
	origin: string
	idempotencyKey: string
	createdAt?: number
}

export type ApplyStatus =
	| 'applied'
	| 'duplicate'
	| 'stale'
	| 'rejected'
	| 'deferred'
	| 'conflict'

export interface ApplyResult {
	idempotencyKey: string | null
	status: ApplyStatus
	reason?: string
}

/** D1 read replicas can lag; replication reads must see its own writes
 *  (dedupe/LWW correctness), so every op goes to the primary. */
function primaryDb(db: D1Database): D1Database {
	const anyDb = db as unknown as { withSession?: (c: string) => D1Database }
	return typeof anyDb.withSession === 'function' ? anyDb.withSession('first-primary') : db
}

export function resolveOrigin(raw: string | undefined): string | null {
	const origin = raw ?? 'cf'
	return /^[A-Za-z0-9_-]{1,32}$/.test(origin) ? origin : null
}

const SCHEMA_DDL = [
	`CREATE TABLE IF NOT EXISTS outbox(
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		entity TEXT NOT NULL, entity_id TEXT NOT NULL, op TEXT NOT NULL,
		payload TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
		delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0)`,
	`CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(delivered_at, id)`,
	`CREATE TABLE IF NOT EXISTS applied_events(
		idempotency_key TEXT PRIMARY KEY, entity TEXT NOT NULL,
		entity_id TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		result TEXT NOT NULL, applied_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS entity_versions(
		entity TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL,
		origin TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
		updated_at INTEGER NOT NULL, PRIMARY KEY(entity, entity_id))`,
	`CREATE TABLE IF NOT EXISTS replication_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS replicated_accounts(
		replication_id TEXT PRIMARY KEY, username TEXT NOT NULL,
		username_lower TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
		email TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
		cf_account_id INTEGER, version INTEGER NOT NULL, origin TEXT NOT NULL,
		updated_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS replicated_settings(
		account_replication_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
		version INTEGER NOT NULL, origin TEXT NOT NULL,
		PRIMARY KEY(account_replication_id, key))`,
	`CREATE TABLE IF NOT EXISTS replicated_rooms(
		replication_id TEXT PRIMARY KEY, name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '', creator_replication_id TEXT,
		accessibility INTEGER NOT NULL DEFAULT 1, image_name TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		updated_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS replicated_room_favorites(
		account_replication_id TEXT NOT NULL, room_replication_id TEXT NOT NULL,
		present INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		PRIMARY KEY(account_replication_id, room_replication_id))`,
	`CREATE TABLE IF NOT EXISTS replicated_chat_threads(
		replication_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '',
		created_by_replication_id TEXT, member_replication_ids TEXT NOT NULL DEFAULT '[]',
		created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		updated_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS replicated_chat_messages(
		replication_id TEXT PRIMARY KEY, thread_replication_id TEXT NOT NULL,
		account_replication_id TEXT NOT NULL, body TEXT NOT NULL,
		created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS idx_repl_messages_thread
		ON replicated_chat_messages(thread_replication_id, created_at)`,
	`CREATE TABLE IF NOT EXISTS replicated_wishlist_items(
		account_replication_id TEXT NOT NULL, item_key TEXT NOT NULL,
		present INTEGER NOT NULL, item TEXT NOT NULL DEFAULT '{}',
		version INTEGER NOT NULL, origin TEXT NOT NULL,
		PRIMARY KEY(account_replication_id, item_key))`,
]

// Once per isolate, memoized like ensureAnnouncementTable; a failure clears
// the memo so the next request retries. Idempotent DDL — safe whether or
// not migration 0031 has run.
let tablesReady: Promise<void> | null = null
export function ensureReplicationTables(db: D1Database): Promise<void> {
	if (tablesReady === null) {
		tablesReady = (async () => {
			const primary = primaryDb(db)
			await primary.batch(SCHEMA_DDL.map((sql) => primary.prepare(sql)))
		})().catch((err: unknown) => {
			tablesReady = null
			throw err
		})
	}
	return tablesReady
}

/** Test hook: forget that the tables were created (fresh DB per test file). */
export function resetReplicationTableCache(): void {
	tablesReady = null
	announcementColumns = null
}

const cmpVersion = (v1: number, o1: string, v2: number, o2: string): number =>
	v1 !== v2 ? v1 - v2 : o1 < o2 ? -1 : o1 > o2 ? 1 : 0

const str = (v: unknown, max: number): string =>
	typeof v === 'string' ? v.slice(0, max) : ''

function hasCredentialKey(value: unknown, depth = 0): boolean {
	if (depth > 4 || value === null || typeof value !== 'object') return false
	if (Array.isArray(value)) return value.some((v) => hasCredentialKey(v, depth + 1))
	return Object.entries(value as Record<string, unknown>).some(
		([k, v]) => CREDENTIAL_KEY.test(k) || hasCredentialKey(v, depth + 1)
	)
}

/** Local numeric id if `rid` is one of OUR origin's rows (`cf:<id>`), else null. */
function localIdOf(rid: unknown, origin: string): number | null {
	if (typeof rid !== 'string') return null
	const prefix = `${origin}:`
	if (!rid.startsWith(prefix)) return null
	const n = Number(rid.slice(prefix.length))
	return Number.isInteger(n) && n > 0 ? n : null
}

async function rowExists(
	db: D1Database,
	sql: string,
	bind: unknown
): Promise<boolean> {
	try {
		return (await db.prepare(sql).bind(bind).first()) !== null
	} catch {
		// Referenced table belongs to another worker and may not exist in
		// this database yet (tests, fresh envs): treat as "row not here".
		return false
	}
}

/** An account reference resolves if a shadow exists, or it names a real
 *  CF account (`cf:<id>` present in the auth-owned `accounts` table). */
async function accountExists(db: D1Database, rid: unknown, origin: string): Promise<boolean> {
	if (typeof rid !== 'string' || !rid) return false
	if (await rowExists(db, 'SELECT 1 FROM replicated_accounts WHERE replication_id = ?1', rid))
		return true
	const local = localIdOf(rid, origin)
	return local !== null && rowExists(db, 'SELECT 1 FROM accounts WHERE account_id = ?1', local)
}

async function roomExists(db: D1Database, rid: unknown, origin: string): Promise<boolean> {
	if (typeof rid !== 'string' || !rid) return false
	if (await rowExists(db, 'SELECT 1 FROM replicated_rooms WHERE replication_id = ?1', rid))
		return true
	const local = localIdOf(rid, origin)
	return local !== null && rowExists(db, 'SELECT 1 FROM rooms WHERE room_id = ?1', local)
}

async function threadExists(db: D1Database, rid: unknown, origin: string): Promise<boolean> {
	if (typeof rid !== 'string' || !rid) return false
	if (
		await rowExists(db, 'SELECT 1 FROM replicated_chat_threads WHERE replication_id = ?1', rid)
	)
		return true
	const local = localIdOf(rid, origin)
	return (
		local !== null &&
		rowExists(db, 'SELECT 1 FROM message_thread WHERE chat_thread_id = ?1', local)
	)
}

/** CF account id for a replication id, where a mapping is known. */
async function cfAccountIdOf(
	db: D1Database,
	rid: unknown,
	origin: string
): Promise<number | null> {
	const local = localIdOf(rid, origin)
	if (local !== null) return local
	if (typeof rid !== 'string') return null
	const row = await db
		.prepare('SELECT cf_account_id FROM replicated_accounts WHERE replication_id = ?1')
		.bind(rid)
		.first<{ cf_account_id: number | null }>()
		.catch(() => null)
	return row?.cf_account_id ?? null
}

// The real announcement table may predate link_uri/link_label; only write
// columns that exist (same drift tolerance as ensureAnnouncementTable).
let announcementColumns: Promise<Set<string>> | null = null
function getAnnouncementColumns(db: D1Database): Promise<Set<string>> {
	if (announcementColumns === null) {
		announcementColumns = (async () => {
			await ensureAnnouncementTable(db)
			const rows = await primaryDb(db)
				.prepare('PRAGMA table_info(announcement)')
				.all<{ name: string }>()
			return new Set((rows.results ?? []).map((r) => r.name))
		})().catch((err: unknown) => {
			announcementColumns = null
			throw err
		})
	}
	return announcementColumns
}

function entityVersionStmt(
	db: D1Database,
	ev: ReplicationEvent,
	deleted: boolean,
	now: number
): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO entity_versions VALUES (?1, ?2, ?3, ?4, ?5, ?6)
			 ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
			 origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at`
		)
		.bind(ev.entity, ev.entityId, ev.version, ev.origin, deleted ? 1 : 0, now)
}

function appliedStmt(db: D1Database, ev: ReplicationEvent, result: string, now: number) {
	return db
		.prepare('INSERT INTO applied_events VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
		.bind(ev.idempotencyKey, ev.entity, ev.entityId, ev.version, ev.origin, result, now)
}

async function applyEvent(
	db: D1Database,
	origin: string,
	raw: unknown
): Promise<ApplyResult> {
	const ev = raw as Partial<ReplicationEvent> | null
	const key = typeof ev?.idempotencyKey === 'string' ? ev.idempotencyKey : null
	const bad = (reason: string): ApplyResult => ({ idempotencyKey: key, status: 'rejected', reason })
	if (!ev || typeof ev !== 'object') return bad('not_an_object')
	if (!ev.entity || !REPLICATED_ENTITIES[ev.entity]) return bad('entity_not_replicated')
	if (!ev.op || !REPLICATED_ENTITIES[ev.entity]!.includes(ev.op)) return bad('op_not_allowed')
	if (typeof ev.entityId !== 'string' || !ev.entityId || ev.entityId.length > 300)
		return bad('bad_entity_id')
	if (!key || key.length > 400) return bad('bad_idempotency_key')
	if (!Number.isInteger(ev.version) || (ev.version as number) < 0) return bad('bad_version')
	if (typeof ev.origin !== 'string' || !ev.origin || ev.origin.length > 64)
		return bad('bad_origin')
	if (!ev.payload || typeof ev.payload !== 'object' || Array.isArray(ev.payload))
		return bad('bad_payload')
	if (JSON.stringify(ev.payload).length > MAX_PAYLOAD_BYTES) return bad('payload_too_large')
	if (hasCredentialKey(ev.payload)) return bad('credential_field_not_replicated')
	if (ev.origin === origin)
		return { idempotencyKey: key, status: 'duplicate', reason: 'self_origin' }

	const event = ev as ReplicationEvent
	const p = event.payload
	const now = Date.now()
	const retry = (status: ApplyStatus, reason: string): ApplyResult => ({
		idempotencyKey: key,
		status,
		reason,
	})

	// Terminal write set: entity write(s) + entity_versions + applied_events
	// in ONE D1 batch (transaction), so a crash cannot half-apply an event
	// or lose the dedupe record. Deferred/conflict write nothing, so
	// redelivery re-evaluates instead of returning duplicate.
	const commit = async (writes: D1PreparedStatement[]): Promise<ApplyResult> => {
		try {
			await db.batch([
				...writes,
				entityVersionStmt(db, event, event.op === 'delete', now),
				appliedStmt(db, event, 'applied', now),
			])
			return { idempotencyKey: key, status: 'applied' }
		} catch (err) {
			// Concurrent redelivery won the race: its applied_events row (or a
			// username unique index) is what collided.
			if (
				await rowExists(
					db,
					'SELECT 1 FROM applied_events WHERE idempotency_key = ?1',
					key
				)
			)
				return { idempotencyKey: key, status: 'duplicate' }
			if (event.entity === 'account' && /UNIQUE/i.test(String(err)))
				return retry('conflict', 'username_taken_by_other_account')
			throw err
		}
	}
	const done = async (status: 'duplicate' | 'stale'): Promise<ApplyResult> => {
		await db.batch([appliedStmt(db, event, status, now)]).catch(() => {
			// Already recorded by a concurrent delivery; status is the same.
		})
		return { idempotencyKey: key, status }
	}

	if (await rowExists(db, 'SELECT 1 FROM applied_events WHERE idempotency_key = ?1', key))
		return { idempotencyKey: key, status: 'duplicate' }

	if (!APPEND_ONLY.has(event.entity)) {
		const cur = await db
			.prepare('SELECT version, origin FROM entity_versions WHERE entity = ?1 AND entity_id = ?2')
			.bind(event.entity, event.entityId)
			.first<{ version: number; origin: string }>()
		if (cur && cmpVersion(event.version, event.origin, cur.version, cur.origin) <= 0)
			return done('stale')
	}

	switch (event.entity) {
		case 'account': {
			const existing = await db
				.prepare(
					'SELECT username, display_name, email FROM replicated_accounts WHERE replication_id = ?1'
				)
				.bind(event.entityId)
				.first<{ username: string; display_name: string; email: string }>()
			if (existing) {
				// Profile LWW; username immutable, credentials never replicate.
				return commit([
					db
						.prepare(
							`UPDATE replicated_accounts SET display_name = ?1, email = ?2,
							 version = ?3, origin = ?4, updated_at = ?5 WHERE replication_id = ?6`
						)
						.bind(
							str(p.displayName, 32) || existing.display_name,
							str(p.email, 254) || existing.email,
							event.version,
							event.origin,
							now,
							event.entityId
						),
				])
			}
			const username = str(p.username, 20)
			if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return bad('bad_username')
			const lower = username.toLowerCase()
			if (
				await rowExists(
					db,
					'SELECT 1 FROM replicated_accounts WHERE username_lower = ?1',
					lower
				)
			)
				return retry('conflict', 'username_taken_by_other_account')
			// A real CF account already holding the username is the same
			// conflict — never auto-link a shadow to it by name alone.
			if (await rowExists(db, 'SELECT 1 FROM accounts WHERE username_lower = ?1', lower))
				return retry('conflict', 'username_taken_by_other_account')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_accounts(replication_id, username, username_lower,
						 display_name, email, created_at, cf_account_id, version, origin, updated_at)
						 VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9)`
					)
					.bind(
						event.entityId,
						username,
						lower,
						str(p.displayName, 32) || username,
						str(p.email, 254),
						Number(p.createdAt) || now,
						event.version,
						event.origin,
						now
					),
			])
		}
		case 'settings': {
			if (!(await accountExists(db, p.accountReplicationId, origin)))
				return retry('deferred', 'account_missing')
			const settingKey = str(p.key, 128)
			if (!settingKey) return bad('bad_key')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_settings VALUES (?1, ?2, ?3, ?4, ?5)
						 ON CONFLICT(account_replication_id, key) DO UPDATE SET
						 value = excluded.value, version = excluded.version, origin = excluded.origin`
					)
					.bind(
						p.accountReplicationId,
						settingKey,
						JSON.stringify(p.value ?? null),
						event.version,
						event.origin
					),
			])
		}
		case 'room': {
			if (
				p.creatorReplicationId &&
				!(await accountExists(db, p.creatorReplicationId, origin))
			)
				return retry('deferred', 'creator_missing')
			const existing = await db
				.prepare('SELECT name, accessibility FROM replicated_rooms WHERE replication_id = ?1')
				.bind(event.entityId)
				.first<{ name: string; accessibility: number }>()
			const accessibility = [0, 1, 2].includes(Number(p.accessibility))
				? Number(p.accessibility)
				: (existing?.accessibility ?? 1)
			// visits/counters deliberately not stored: they never replicate.
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_rooms(replication_id, name, description,
						 creator_replication_id, accessibility, image_name, created_at,
						 version, origin, updated_at)
						 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
						 ON CONFLICT(replication_id) DO UPDATE SET name = excluded.name,
						 description = excluded.description, accessibility = excluded.accessibility,
						 image_name = excluded.image_name, version = excluded.version,
						 origin = excluded.origin, updated_at = excluded.updated_at`
					)
					.bind(
						event.entityId,
						str(p.name, 64) || existing?.name || 'Room',
						str(p.description, 2000),
						typeof p.creatorReplicationId === 'string' ? p.creatorReplicationId : null,
						accessibility,
						str(p.imageName, 256),
						Number(p.createdAt) || now,
						event.version,
						event.origin,
						now
					),
			])
		}
		case 'room_favorite': {
			if (
				!(await accountExists(db, p.accountReplicationId, origin)) ||
				!(await roomExists(db, p.roomReplicationId, origin))
			)
				return retry('deferred', 'account_or_room_missing')
			if (typeof p.present !== 'boolean') return bad('present_must_be_boolean')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_room_favorites VALUES (?1, ?2, ?3, ?4, ?5)
						 ON CONFLICT(account_replication_id, room_replication_id) DO UPDATE SET
						 present = excluded.present, version = excluded.version,
						 origin = excluded.origin`
					)
					.bind(
						p.accountReplicationId,
						p.roomReplicationId,
						p.present ? 1 : 0,
						event.version,
						event.origin
					),
			])
		}
		case 'chat_thread': {
			const members = Array.isArray(p.memberReplicationIds)
				? p.memberReplicationIds.slice(0, 100)
				: []
			for (const rid of members) {
				if (!(await accountExists(db, rid, origin)))
					return retry('deferred', 'member_missing')
			}
			if (
				p.createdByReplicationId &&
				!(await accountExists(db, p.createdByReplicationId, origin))
			)
				return retry('deferred', 'creator_missing')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_chat_threads(replication_id, name,
						 created_by_replication_id, member_replication_ids, created_at,
						 version, origin, updated_at)
						 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
						 ON CONFLICT(replication_id) DO UPDATE SET name = excluded.name,
						 member_replication_ids = excluded.member_replication_ids,
						 version = excluded.version, origin = excluded.origin,
						 updated_at = excluded.updated_at`
					)
					.bind(
						event.entityId,
						str(p.name, 64),
						typeof p.createdByReplicationId === 'string'
							? p.createdByReplicationId
							: null,
						JSON.stringify([...new Set(members)]),
						Number(p.createdAt) || now,
						event.version,
						event.origin,
						now
					),
			])
		}
		case 'chat_message': {
			if (
				await rowExists(
					db,
					'SELECT 1 FROM replicated_chat_messages WHERE replication_id = ?1',
					event.entityId
				)
			)
				return done('duplicate')
			if (
				!(await threadExists(db, p.threadReplicationId, origin)) ||
				!(await accountExists(db, p.accountReplicationId, origin))
			)
				return retry('deferred', 'thread_or_account_missing')
			if (typeof p.body !== 'string' || !p.body) return bad('bad_body')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_chat_messages VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
					)
					.bind(
						event.entityId,
						p.threadReplicationId,
						p.accountReplicationId,
						p.body.slice(0, 4000),
						Number(p.createdAt) || now,
						event.version,
						event.origin
					),
			])
		}
		case 'wishlist_item': {
			if (!(await accountExists(db, p.accountReplicationId, origin)))
				return retry('deferred', 'account_missing')
			if (typeof p.itemKey !== 'string' || !p.itemKey) return bad('bad_item_key')
			if (typeof p.present !== 'boolean') return bad('present_must_be_boolean')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_wishlist_items VALUES (?1, ?2, ?3, ?4, ?5, ?6)
						 ON CONFLICT(account_replication_id, item_key) DO UPDATE SET
						 present = excluded.present, item = excluded.item,
						 version = excluded.version, origin = excluded.origin`
					)
					.bind(
						p.accountReplicationId,
						p.itemKey,
						p.present ? 1 : 0,
						JSON.stringify(p.item ?? {}),
						event.version,
						event.origin
					),
			])
		}
		case 'announcement': {
			const annId = Number(p.announcementId) || Number(event.entityId)
			if (!Number.isInteger(annId) || annId <= 0) return bad('bad_announcement_id')
			const columns = await getAnnouncementColumns(db)
			if (event.op === 'delete') {
				// Tombstone lands in entity_versions via commit(), so a stale
				// create redelivered later cannot resurrect the row.
				return commit([
					db.prepare('DELETE FROM announcement WHERE announcement_id = ?1').bind(annId),
				])
			}
			const targetRids = Array.isArray(p.targetReplicationIds)
				? p.targetReplicationIds
				: []
			const mappedTargets: number[] = []
			for (const rid of targetRids) {
				const id = await cfAccountIdOf(db, rid, origin)
				if (id !== null) mappedTargets.push(id)
			}
			const targetJson =
				targetRids.length === 0
					? null
					: JSON.stringify(mappedTargets.length > 0 ? mappedTargets : [-1])
			const createdBy = (await cfAccountIdOf(db, p.createdByReplicationId, origin)) ?? 0
			const createdAt = new Date(Number(p.createdAt) || now).toISOString()
			const cols = [
				'announcement_id',
				'title',
				'body',
				'image_name',
				'created_by',
				'created_at',
			]
			const vals: unknown[] = [
				annId,
				str(p.title, 120),
				str(p.body, 4000),
				str(p.imageName, 256) || null,
				createdBy,
				createdAt,
			]
			if (columns.has('link_uri')) {
				cols.push('link_uri')
				vals.push(str(p.linkUri, 1024) || null)
			}
			if (columns.has('link_label')) {
				cols.push('link_label')
				vals.push(str(p.linkLabel, 128) || null)
			}
			if (columns.has('target_account_ids')) {
				cols.push('target_account_ids')
				vals.push(targetJson)
			}
			const placeholders = cols.map((_, i) => `?${i + 1}`).join(', ')
			const updates = cols
				.filter((c) => c !== 'announcement_id' && c !== 'created_at')
				.map((c) => `${c} = excluded.${c}`)
				.join(', ')
			return commit([
				db
					.prepare(
						`INSERT INTO announcement (${cols.join(', ')}) VALUES (${placeholders})
						 ON CONFLICT(announcement_id) DO UPDATE SET ${updates}`
					)
					.bind(...vals),
			])
		}
		default:
			return bad('entity_not_replicated')
	}
}

/** Apply a relay batch in order; one bad event never blocks the rest.
 *  Applied events are never re-enqueued (no echo). */
export async function applyReplicationEvents(
	db: D1Database,
	origin: string,
	events: unknown[]
): Promise<ApplyResult[]> {
	await ensureReplicationTables(db)
	const primary = primaryDb(db)
	const results: ApplyResult[] = []
	let maxObserved = 0
	for (const raw of events) {
		const result = await applyEvent(primary, origin, raw)
		results.push(result)
		const version = (raw as Partial<ReplicationEvent> | null)?.version
		if (
			result.status !== 'rejected' &&
			result.reason !== 'self_origin' &&
			Number.isInteger(version) &&
			(version as number) > maxObserved
		)
			maxObserved = version as number
	}
	if (maxObserved > 0) {
		// Lamport: observing a higher remote version advances our clock so
		// future local enqueues order after everything we have seen.
		await primary
			.prepare(
				`INSERT INTO replication_state VALUES ('lamport', ?1)
				 ON CONFLICT(key) DO UPDATE SET
				 value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`
			)
			.bind(String(maxObserved))
			.run()
	}
	return results
}

/**
 * Enqueue a local CF write for the relay. Write routes must call this in
 * the same D1 batch as the write it describes; until they do (separate
 * audit job), this is exercised only by tests. Refuses non-allowlisted
 * entities/ops and credential-shaped payloads, exactly like apply.
 */
export async function enqueueReplicationEvent(
	db: D1Database,
	origin: string,
	entity: string,
	entityId: string,
	op: string,
	payload: Record<string, unknown>
): Promise<ReplicationEvent> {
	if (!REPLICATED_ENTITIES[entity]?.includes(op))
		throw new Error(`refusing to enqueue non-replicated ${entity}/${op}`)
	if (hasCredentialKey(payload))
		throw new Error('refusing to enqueue credential-shaped payload')
	await ensureReplicationTables(db)
	const primary = primaryDb(db)
	const row = await primary
		.prepare(
			`INSERT INTO replication_state VALUES ('lamport', '1')
			 ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
			 RETURNING CAST(value AS INTEGER) AS version`
		)
		.first<{ version: number }>()
	const version = row!.version
	const event: ReplicationEvent = {
		entity,
		entityId: String(entityId),
		op,
		payload,
		version,
		origin,
		idempotencyKey: `${origin}:${entity}:${entityId}:${version}`,
		createdAt: Date.now(),
	}
	await primary.batch([
		primary
			.prepare(
				`INSERT INTO outbox(entity, entity_id, op, payload, version, origin,
				 idempotency_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
			)
			.bind(
				entity,
				event.entityId,
				op,
				JSON.stringify(payload),
				version,
				origin,
				event.idempotencyKey,
				event.createdAt
			),
		entityVersionStmt(primary, event, op === 'delete', event.createdAt!),
	])
	return event
}

export async function pendingOutbox(
	db: D1Database,
	afterId: number,
	limit: number
): Promise<{ events: Array<ReplicationEvent & { id: number }>; nextCursor: number }> {
	await ensureReplicationTables(db)
	const clamped = Math.min(Math.max(Math.trunc(limit) || 200, 1), 500)
	const after = Math.max(Math.trunc(afterId) || 0, 0)
	const rows = await primaryDb(db)
		.prepare(
			`SELECT * FROM outbox WHERE delivered_at IS NULL AND id > ?1 ORDER BY id LIMIT ?2`
		)
		.bind(after, clamped)
		.all<{
			id: number
			entity: string
			entity_id: string
			op: string
			payload: string
			version: number
			origin: string
			idempotency_key: string
			created_at: number
		}>()
	const events = (rows.results ?? []).map((r) => ({
		id: r.id,
		entity: r.entity,
		entityId: r.entity_id,
		op: r.op,
		payload: JSON.parse(r.payload) as Record<string, unknown>,
		version: r.version,
		origin: r.origin,
		idempotencyKey: r.idempotency_key,
		createdAt: r.created_at,
	}))
	return { events, nextCursor: events.length ? events[events.length - 1]!.id : after }
}

/** Mark outbox rows delivered. Idempotent: re-acking counts 0. */
export async function ackOutbox(db: D1Database, ids: unknown[]): Promise<number> {
	await ensureReplicationTables(db)
	const primary = primaryDb(db)
	const clean = ids
		.slice(0, 1000)
		.map((id) => Math.trunc(Number(id)))
		.filter((id) => Number.isInteger(id) && id > 0)
	if (clean.length === 0) return 0
	const now = Date.now()
	const results = await primary.batch(
		clean.map((id) =>
			primary
				.prepare('UPDATE outbox SET delivered_at = ?1 WHERE id = ?2 AND delivered_at IS NULL')
				.bind(now, id)
		)
	)
	return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0)
}

export async function replicationStatus(
	db: D1Database,
	origin: string
): Promise<Record<string, unknown>> {
	await ensureReplicationTables(db)
	const primary = primaryDb(db)
	const count = async (sql: string): Promise<number> => {
		const row = await primary.prepare(sql).first<{ n: number }>()
		return row?.n ?? 0
	}
	const lamportRow = await primary
		.prepare(`SELECT value FROM replication_state WHERE key = 'lamport'`)
		.first<{ value: string }>()
	return {
		origin,
		lamport: Number(lamportRow?.value ?? 0) || 0,
		outboxPending: await count('SELECT COUNT(*) AS n FROM outbox WHERE delivered_at IS NULL'),
		outboxDelivered: await count(
			'SELECT COUNT(*) AS n FROM outbox WHERE delivered_at IS NOT NULL'
		),
		appliedEvents: await count('SELECT COUNT(*) AS n FROM applied_events'),
		replicated: {
			accounts: await count('SELECT COUNT(*) AS n FROM replicated_accounts'),
			rooms: await count('SELECT COUNT(*) AS n FROM replicated_rooms'),
			chatThreads: await count('SELECT COUNT(*) AS n FROM replicated_chat_threads'),
			chatMessages: await count('SELECT COUNT(*) AS n FROM replicated_chat_messages'),
		},
	}
}
