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
 * Enqueue side: D1 triggers (`repl_enqueue_*`, migration 0032, also
 * installed lazily by `ensureReplicationTables` for source tables that
 * exist) enqueue every local write to the replicated entities in the SAME
 * transaction as the write, whichever worker/route made it — accounts and
 * rooms are JSON blobs, so the triggers fire only when a replicated field
 * actually changes (visit/XP/stat blob churn enqueues nothing). Apply
 * suppresses echo by setting `replication_state.applying=1` inside its
 * commit batch; triggers check it. `settings` is the one entity with no
 * trigger: it lives in KV (playersettings/chat/api writers, no D1), so
 * live settings changes do not enqueue yet — the backfill snapshot does
 * include current KV settings. System rows (accounts 0/1, dorm room 1)
 * never replicate. Triggers are only installed once a replication
 * endpoint is called with REPL_TOKEN set, so nothing enqueues while
 * replication is disabled; run the backfill before starting the relay.
 */

export const REPLICATED_ENTITIES: Record<string, readonly string[]> = {
	account: ['upsert'],
	settings: ['set'],
	room: ['upsert', 'delete'],
	room_favorite: ['set'],
	subscription: ['set'],
	chat_thread: ['upsert'],
	chat_message: ['append'],
	wishlist_item: ['set'],
	announcement: ['upsert', 'delete'],
}
const APPEND_ONLY = new Set(['chat_message'])
// Terminally rejected even though unknown: never replicate (econ stays
// CF-authoritative; sessions/presence ephemeral). Other unknown
// entities are a newer peer and defer instead (see applyEvent).
const NEVER_REPLICATED = new Set(['econ', 'balance', 'wallet', 'currency', 'purchase', 'session', 'presence'])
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
		updated_at INTEGER NOT NULL, profile_image TEXT, banner_image TEXT,
		is_developer INTEGER, is_moderator INTEGER, has_plus INTEGER)`,
	`CREATE TABLE IF NOT EXISTS replicated_settings(
		account_replication_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
		version INTEGER NOT NULL, origin TEXT NOT NULL,
		PRIMARY KEY(account_replication_id, key))`,
	`CREATE TABLE IF NOT EXISTS replicated_rooms(
		replication_id TEXT PRIMARY KEY, name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '', creator_replication_id TEXT,
		accessibility INTEGER NOT NULL DEFAULT 1, image_name TEXT NOT NULL DEFAULT '',
		scene_location TEXT NOT NULL DEFAULT '', data_blob TEXT NOT NULL DEFAULT '',
		max_capacity INTEGER NOT NULL DEFAULT 4,
		created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		updated_at INTEGER NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS replicated_room_favorites(
		account_replication_id TEXT NOT NULL, room_replication_id TEXT NOT NULL,
		present INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		PRIMARY KEY(account_replication_id, room_replication_id))`,
	`CREATE TABLE IF NOT EXISTS replicated_subscriptions(
		subscriber_replication_id TEXT NOT NULL, subscribed_to_replication_id TEXT NOT NULL,
		present INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
		PRIMARY KEY(subscriber_replication_id, subscribed_to_replication_id))`,
	`CREATE TABLE IF NOT EXISTS player_subscription(
		subscriber_id INTEGER NOT NULL, subscribed_to_id INTEGER NOT NULL,
		created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
		PRIMARY KEY (subscriber_id, subscribed_to_id))`,
	`CREATE INDEX IF NOT EXISTS idx_player_subscription_to
		ON player_subscription (subscribed_to_id)`,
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

/**
 * Enqueue triggers + backfill share payload/id SQL expressions, built from
 * a row prefix (`NEW`/`OLD` in triggers, a table alias in backfill SELECTs)
 * so the two can never drift. Origin is read from replication_state (set
 * once, default `cf`) so trigger SQL needs no per-deployment templating.
 * Migration 0032 carries the same trigger DDL for operator-applied setup;
 * a test asserts every trigger name below appears in that file.
 */
const ORIGIN_SQL = `COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf')`
const NOT_APPLYING_SQL = `COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1'`
const NOW_MS_SQL = `CAST(strftime('%s', 'now') AS INTEGER) * 1000`
const LAMPORT_SQL = `CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER)`
const epochMs = (expr: string): string =>
	`COALESCE(CAST(strftime('%s', ${expr}) AS INTEGER) * 1000, ${NOW_MS_SQL})`

const accountIdSql = (r: string): string =>
	`${ORIGIN_SQL} || ':' || json_extract(${r}.data, '$.accountId')`
// Profile whitelist on the account upsert (2026-12-25): before this
// the payload was username/displayName/email only, so profileImage
// (avatar thumbnail `profile/...` or a camera photo `sharecamera/...`
// chosen as the picture), banner, staff flags and setup never reached
// CMO — post-seed accounts had no picture there and admin New
// Accounts showed initials for everyone new. Never passwordHash,
// birthday value, device/platform ids or IPs.
const accountPayloadSql = (r: string): string =>
	`json_object('username', json_extract(${r}.data, '$.username'),
		'displayName', COALESCE(json_extract(${r}.data, '$.displayName'), json_extract(${r}.data, '$.username')),
		'email', COALESCE(json_extract(${r}.data, '$.email'), ''),
		'createdAt', ${epochMs(`json_extract(${r}.data, '$.createdAt')`)},
		'profileImage', json_extract(${r}.data, '$.profileImage'),
		'bannerImage', json_extract(${r}.data, '$.bannerImage'),
		'bio', json_extract(${r}.data, '$.bio'),
		'displayEmoji', json_extract(${r}.data, '$.displayEmoji'),
		'personalPronouns', json_extract(${r}.data, '$.personalPronouns'),
		'isDeveloper', json_extract(${r}.data, '$.isDeveloper'),
		'isModerator', json_extract(${r}.data, '$.isModerator'),
		'isVolunteerModerator', json_extract(${r}.data, '$.isVolunteerModerator'),
		'hasPlus', json_extract(${r}.data, '$.hasPlus'),
		'isJunior', json_extract(${r}.data, '$.isJunior'),
		'lastLoginTime', json_extract(${r}.data, '$.lastLoginTime'),
		'voiceBanUntil', json_extract(${r}.data, '$.voiceBanUntil'),
		'canScreenshare', json_extract(${r}.data, '$.canScreenshare'),
		'setup', json_extract(${r}.data, '$.setup'))`
const roomIdSql = (r: string): string =>
	`${ORIGIN_SQL} || ':' || json_extract(${r}.data, '$.RoomId')`
// Scene fields come from the `subroom` table (UnitySceneId + save blob
// KEY, e.g. '2026-09-20/<guid>' — a CDN reference, never blob bytes, so
// payloads stay small). Without them a replicated room (e.g. RoomId 47
// RecHolidayMarket) lands on the VM unjoinable: no scene location.
// `withScene=false` for DBs without a subroom table (fresh/test envs):
// a trigger body referencing a missing table would break room writes.
const roomPayloadSql = (r: string, withScene = true): string => {
	const scene = withScene
		? `,
		'sceneLocation', COALESCE((SELECT json_extract(s.data, '$.UnitySceneId') FROM subroom s
			WHERE s.room_id = json_extract(${r}.data, '$.RoomId') ORDER BY s.sub_room_id LIMIT 1), ''),
		'dataBlob', COALESCE((SELECT COALESCE(json_extract(s.data, '$.RoomDataBlob'),
			(SELECT json_extract(ss.data, '$.DataBlob') FROM subroom_save ss
				WHERE ss.sub_room_data_save_id = s.current_save_id))
			FROM subroom s WHERE s.room_id = json_extract(${r}.data, '$.RoomId')
			ORDER BY s.sub_room_id LIMIT 1), ''),
		'subRooms', COALESCE((SELECT json_group_array(json_object(
				'subRoomId', s.sub_room_id,
				'name', COALESCE(json_extract(s.data, '$.Name'), ''),
				'unitySceneId', COALESCE(json_extract(s.data, '$.UnitySceneId'), ''),
				'dataBlob', COALESCE(json_extract(s.data, '$.RoomDataBlob'),
					(SELECT json_extract(ss.data, '$.DataBlob') FROM subroom_save ss
						WHERE ss.sub_room_data_save_id = s.current_save_id), ''),
				'maxPlayers', COALESCE(json_extract(s.data, '$.MaxPlayers'), 4),
				'accessibility', COALESCE(json_extract(s.data, '$.Accessibility'), 1)))
			FROM (SELECT * FROM subroom WHERE room_id = json_extract(${r}.data, '$.RoomId')
				ORDER BY sub_room_id) s), json('[]'))`
		: ''
	return `json_object('name', json_extract(${r}.data, '$.Name'),
		'description', COALESCE(json_extract(${r}.data, '$.Description'), ''),
		'creatorReplicationId', CASE WHEN json_extract(${r}.data, '$.CreatorAccountId') > 1
			THEN ${ORIGIN_SQL} || ':' || json_extract(${r}.data, '$.CreatorAccountId') END,
		'accessibility', COALESCE(json_extract(${r}.data, '$.Accessibility'), 1),
		'imageName', COALESCE(json_extract(${r}.data, '$.ImageName'), ''),
		'maxCapacity', COALESCE(json_extract(${r}.data, '$.MaxPlayers'), 4),
		'createdAt', ${epochMs(`json_extract(${r}.data, '$.CreatedAt')`)}${scene})`
}
const threadIdSql = (r: string): string => `${ORIGIN_SQL} || ':' || ${r}.chat_thread_id`
const threadPayloadSql = (r: string): string =>
	`json_object('name', COALESCE(${r}.chat_thread_name, ''),
		'createdByReplicationId', NULL,
		'memberReplicationIds', (SELECT COALESCE(json_group_array(${ORIGIN_SQL} || ':' || player_id), '[]')
			FROM thread_member WHERE chat_thread_id = ${r}.chat_thread_id),
		'createdAt', ${epochMs(`${r}.created_at`)})`
const threadPayloadByIdSql = (idExpr: string): string =>
	`json_object('name', COALESCE((SELECT chat_thread_name FROM message_thread WHERE chat_thread_id = ${idExpr}), ''),
		'createdByReplicationId', NULL,
		'memberReplicationIds', (SELECT COALESCE(json_group_array(${ORIGIN_SQL} || ':' || player_id), '[]')
			FROM thread_member WHERE chat_thread_id = ${idExpr}),
		'createdAt', ${epochMs(`(SELECT created_at FROM message_thread WHERE chat_thread_id = ${idExpr})`)})`
const messageIdSql = (r: string): string => `${ORIGIN_SQL} || ':' || ${r}.chat_message_id`
const messagePayloadSql = (r: string): string =>
	`json_object('threadReplicationId', ${ORIGIN_SQL} || ':' || ${r}.chat_thread_id,
		'accountReplicationId', ${ORIGIN_SQL} || ':' || ${r}.sender_player_id,
		'body', CASE WHEN json_valid(${r}.contents)
			THEN COALESCE(CAST(json_extract(${r}.contents, '$.Data') AS TEXT), ${r}.contents)
			ELSE ${r}.contents END,
		'createdAt', ${epochMs(`${r}.time_sent`)})`
const favoriteIdSql = (r: string): string =>
	`${ORIGIN_SQL} || ':' || ${r}.player_id || '|' || ${ORIGIN_SQL} || ':' || ${r}.room_id`
const favoritePayloadSql = (r: string): string =>
	`json_object('accountReplicationId', ${ORIGIN_SQL} || ':' || ${r}.player_id,
		'roomReplicationId', ${ORIGIN_SQL} || ':' || ${r}.room_id,
		'present', CASE WHEN ${r}.favorited THEN json('true') ELSE json('false') END)`
const subscriptionIdSql = (r: string): string =>
	`${ORIGIN_SQL} || ':' || ${r}.subscriber_id || '|' || ${ORIGIN_SQL} || ':' || ${r}.subscribed_to_id`
const subscriptionPayloadSql = (r: string, present: boolean): string =>
	`json_object('subscriberReplicationId', ${ORIGIN_SQL} || ':' || ${r}.subscriber_id,
		'subscribedToReplicationId', ${ORIGIN_SQL} || ':' || ${r}.subscribed_to_id,
		'present', json('${present ? 'true' : 'false'}'))`
const wishlistIdSql = (r: string): string =>
	`${ORIGIN_SQL} || ':' || ${r}.account_id || '|' || ${r}.item_key`
const wishlistPayloadSql = (r: string, present: boolean): string =>
	`json_object('accountReplicationId', ${ORIGIN_SQL} || ':' || ${r}.account_id,
		'itemKey', ${r}.item_key,
		'present', json('${present ? 'true' : 'false'}'),
		'item', CASE WHEN json_valid(${r}.payload) THEN json(${r}.payload) ELSE json('{}') END)`
const announcementPayloadSql = (r: string): string =>
	`json_object('announcementId', ${r}.announcement_id,
		'title', ${r}.title, 'body', ${r}.body,
		'imageName', COALESCE(${r}.image_name, ''),
		'linkUri', COALESCE(${r}.link_uri, ''), 'linkLabel', COALESCE(${r}.link_label, ''),
		'createdByReplicationId', CASE WHEN ${r}.created_by > 1
			THEN ${ORIGIN_SQL} || ':' || ${r}.created_by END,
		'targetReplicationIds', CASE
			WHEN json_valid(${r}.target_account_ids) AND json_type(${r}.target_account_ids) = 'array'
			THEN (SELECT COALESCE(json_group_array(${ORIGIN_SQL} || ':' || CAST(value AS INTEGER)), '[]')
				FROM json_each(${r}.target_account_ids))
			ELSE json('[]') END,
		'createdAt', ${epochMs(`${r}.created_at`)})`

function enqueueTrigger(
	name: string,
	event: string,
	table: string,
	when: string,
	entity: string,
	entityId: string,
	op: string,
	payload: string,
	fromSql = ''
): string {
	return `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${table}
		WHEN ${NOT_APPLYING_SQL} AND (${when})
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT '${entity}', ${entityId}, '${op}', ${payload}, ${LAMPORT_SQL}, ${ORIGIN_SQL},
					${ORIGIN_SQL} || ':${entity}:' || (${entityId}) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					${NOW_MS_SQL}${fromSql};
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT '${entity}', ${entityId}, ${LAMPORT_SQL}, ${ORIGIN_SQL}, ${op === 'delete' ? 1 : 0}, ${NOW_MS_SQL}${fromSql}
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END`
}

const blobFieldChanged = (field: string): string =>
	`json_extract(NEW.data, '$.${field}') IS NOT json_extract(OLD.data, '$.${field}')`

/** Source table → its enqueue triggers. Installed only for tables that
 *  exist (a fresh/test DB may lack another worker's tables).
 *  Table names are the REAL prod names: `account` and `room` (singular,
 *  renamed by auth/rooms migration 0005). The plural spellings used here
 *  before never existed in prod, so account/room writes never enqueued
 *  and backfill skipped both — the root cause of CMO missing room 47
 *  and every post-seed account. `withScene` requires room+subroom+
 *  subroom_save to all exist (scene payload subqueries). */
export function buildEnqueueTriggers(withScene = true): Record<string, string[]> {
	return {
	account: [
		enqueueTrigger(
			'repl_enqueue_account_insert',
			'INSERT',
			'account',
			`json_extract(NEW.data, '$.accountId') > 1 AND json_extract(NEW.data, '$.username') IS NOT NULL`,
			'account',
			accountIdSql('NEW'),
			'upsert',
			accountPayloadSql('NEW')
		),
		enqueueTrigger(
			'repl_enqueue_account_update',
			'UPDATE OF data',
			'account',
			`json_extract(NEW.data, '$.accountId') > 1 AND (${['username','displayName','email','profileImage','bannerImage','bio','displayEmoji','personalPronouns','isDeveloper','isModerator','isVolunteerModerator','hasPlus','isJunior','lastLoginTime','voiceBanUntil','canScreenshare','setup'].map(blobFieldChanged).join(' OR ')})`,
			'account',
			accountIdSql('NEW'),
			'upsert',
			accountPayloadSql('NEW')
		),
	],
	room: [
		enqueueTrigger(
			'repl_enqueue_room_insert',
			'INSERT',
			'room',
			`json_extract(NEW.data, '$.RoomId') > 1`,
			'room',
			roomIdSql('NEW'),
			'upsert',
			roomPayloadSql('NEW', withScene)
		),
		enqueueTrigger(
			'repl_enqueue_room_update',
			'UPDATE OF data',
			'room',
			`json_extract(NEW.data, '$.RoomId') > 1 AND (${['Name', 'Description', 'CreatorAccountId', 'Accessibility', 'ImageName', 'MaxPlayers'].map(blobFieldChanged).join(' OR ')})`,
			'room',
			roomIdSql('NEW'),
			'upsert',
			roomPayloadSql('NEW', withScene)
		),
		// Tombstone: without this a deleted room (e.g. RecHolidayMarket
		// 47, rooms migration 0034) lived on on the VM forever. Payload
		// is identity only, like the announcement delete. The subroom
		// delete triggers below cannot resurrect it: they re-emit the
		// parent only while the room row exists.
		enqueueTrigger(
			'repl_enqueue_room_delete',
			'DELETE',
			'room',
			`json_extract(OLD.data, '$.RoomId') > 1`,
			'room',
			roomIdSql('OLD'),
			'delete',
			`json_object('roomId', json_extract(OLD.data, '$.RoomId'),
				'name', COALESCE(json_extract(OLD.data, '$.Name'), ''))`
		),
	],
	interaction: [
		enqueueTrigger(
			'repl_enqueue_favorite_insert',
			'INSERT',
			'interaction',
			`NEW.favorited <> 0`,
			'room_favorite',
			favoriteIdSql('NEW'),
			'set',
			favoritePayloadSql('NEW')
		),
		enqueueTrigger(
			'repl_enqueue_favorite_update',
			'UPDATE OF favorited',
			'interaction',
			`NEW.favorited IS NOT OLD.favorited`,
			'room_favorite',
			favoriteIdSql('NEW'),
			'set',
			favoritePayloadSql('NEW')
		),
	],
	message_thread: [
		enqueueTrigger(
			'repl_enqueue_thread_insert',
			'INSERT',
			'message_thread',
			`1`,
			'chat_thread',
			threadIdSql('NEW'),
			'upsert',
			threadPayloadSql('NEW')
		),
		enqueueTrigger(
			'repl_enqueue_thread_update',
			'UPDATE OF chat_thread_name',
			'message_thread',
			`NEW.chat_thread_name IS NOT OLD.chat_thread_name`,
			'chat_thread',
			threadIdSql('NEW'),
			'upsert',
			threadPayloadSql('NEW')
		),
	],
	thread_member: [
		// Membership is set-state: re-emit the whole thread on join/leave.
		// The payload reads thread_member after the change, so it is exact.
		enqueueTrigger(
			'repl_enqueue_thread_member_insert',
			'INSERT',
			'thread_member',
			`EXISTS (SELECT 1 FROM message_thread WHERE chat_thread_id = NEW.chat_thread_id)`,
			'chat_thread',
			`${ORIGIN_SQL} || ':' || NEW.chat_thread_id`,
			'upsert',
			threadPayloadByIdSql('NEW.chat_thread_id')
		),
		enqueueTrigger(
			'repl_enqueue_thread_member_delete',
			'DELETE',
			'thread_member',
			`EXISTS (SELECT 1 FROM message_thread WHERE chat_thread_id = OLD.chat_thread_id)`,
			'chat_thread',
			`${ORIGIN_SQL} || ':' || OLD.chat_thread_id`,
			'upsert',
			threadPayloadByIdSql('OLD.chat_thread_id')
		),
	],
	message: [
		enqueueTrigger(
			'repl_enqueue_message_insert',
			'INSERT',
			'message',
			`NEW.sender_player_id > 1`,
			'chat_message',
			messageIdSql('NEW'),
			'append',
			messagePayloadSql('NEW')
		),
	],
	item_wishlist: [
		enqueueTrigger(
			'repl_enqueue_wishlist_insert',
			'INSERT',
			'item_wishlist',
			`1`,
			'wishlist_item',
			wishlistIdSql('NEW'),
			'set',
			wishlistPayloadSql('NEW', true)
		),
		enqueueTrigger(
			'repl_enqueue_wishlist_update',
			'UPDATE OF payload',
			'item_wishlist',
			`NEW.payload IS NOT OLD.payload`,
			'wishlist_item',
			wishlistIdSql('NEW'),
			'set',
			wishlistPayloadSql('NEW', true)
		),
		enqueueTrigger(
			'repl_enqueue_wishlist_delete',
			'DELETE',
			'item_wishlist',
			`1`,
			'wishlist_item',
			wishlistIdSql('OLD'),
			'set',
			wishlistPayloadSql('OLD', false)
		),
	],
	player_subscription: [
		enqueueTrigger(
			'repl_enqueue_subscription_insert',
			'INSERT',
			'player_subscription',
			`NEW.subscriber_id > 1 AND NEW.subscribed_to_id > 1 AND NEW.subscriber_id <> NEW.subscribed_to_id`,
			'subscription',
			subscriptionIdSql('NEW'),
			'set',
			subscriptionPayloadSql('NEW', true)
		),
		enqueueTrigger(
			'repl_enqueue_subscription_delete',
			'DELETE',
			'player_subscription',
			`OLD.subscriber_id > 1 AND OLD.subscribed_to_id > 1 AND OLD.subscriber_id <> OLD.subscribed_to_id`,
			'subscription',
			subscriptionIdSql('OLD'),
			'set',
			subscriptionPayloadSql('OLD', false)
		),
	],
	announcement: [
		enqueueTrigger(
			'repl_enqueue_announcement_insert',
			'INSERT',
			'announcement',
			`1`,
			'announcement',
			`CAST(NEW.announcement_id AS TEXT)`,
			'upsert',
			announcementPayloadSql('NEW')
		),
		enqueueTrigger(
			'repl_enqueue_announcement_update',
			'UPDATE',
			'announcement',
			`NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body OR NEW.image_name IS NOT OLD.image_name OR NEW.link_uri IS NOT OLD.link_uri OR NEW.link_label IS NOT OLD.link_label OR NEW.target_account_ids IS NOT OLD.target_account_ids`,
			'announcement',
			`CAST(NEW.announcement_id AS TEXT)`,
			'upsert',
			announcementPayloadSql('NEW')
		),
		enqueueTrigger(
			'repl_enqueue_announcement_delete',
			'DELETE',
			'announcement',
			`1`,
			'announcement',
			`CAST(OLD.announcement_id AS TEXT)`,
			'delete',
			`json_object('announcementId', OLD.announcement_id)`
		),
	],
	...(withScene
		? {
				// Scene/save changes live in subroom, not the room blob:
				// re-emit the parent room so the VM scene never drifts.
				subroom: ['INSERT', 'UPDATE', 'DELETE'].map((event) => {
					const row = event === 'DELETE' ? 'OLD' : 'NEW'
					return enqueueTrigger(
						`repl_enqueue_subroom_${event.toLowerCase()}`,
						event,
						'subroom',
						`${row}.room_id > 1 AND EXISTS (SELECT 1 FROM room WHERE room_id = ${row}.room_id)`,
						'room',
						roomIdSql('r'),
						'upsert',
						roomPayloadSql('r', true),
						` FROM room r WHERE r.room_id = ${row}.room_id`
					)
				}),
			}
		: {}),
	}
}
export const ENQUEUE_TRIGGERS: Record<string, string[]> = buildEnqueueTriggers(true)

// Once per isolate, memoized like ensureAnnouncementTable; a failure clears
// the memo so the next request retries. Idempotent DDL — safe whether or
// not migrations 0031/0032 have run.
let tablesReady: Promise<void> | null = null
export function ensureReplicationTables(db: D1Database, origin?: string): Promise<void> {
	if (tablesReady === null) {
		tablesReady = (async () => {
			const primary = primaryDb(db)
			await primary.batch(SCHEMA_DDL.map((sql) => primary.prepare(sql)))
			for (const col of [
				"scene_location TEXT NOT NULL DEFAULT ''",
				"data_blob TEXT NOT NULL DEFAULT ''",
				'max_capacity INTEGER NOT NULL DEFAULT 4',
			])
				await primary
					.prepare(`ALTER TABLE replicated_rooms ADD COLUMN ${col}`)
					.run()
					.catch(() => {}) // column already present
			for (const col of ['profile_image TEXT', 'banner_image TEXT',
				'is_developer INTEGER', 'is_moderator INTEGER', 'has_plus INTEGER'])
				await primary
					.prepare(`ALTER TABLE replicated_accounts ADD COLUMN ${col}`)
					.run()
					.catch(() => {}) // column already present
			// Account triggers are CREATE IF NOT EXISTS, so a payload/
			// field-list change never installs over the old trigger:
			// drop the two account triggers; the batch below recreates
			// them with the current definition.
			await primary.batch([
				primary.prepare('DROP TRIGGER IF EXISTS repl_enqueue_account_insert'),
				primary.prepare('DROP TRIGGER IF EXISTS repl_enqueue_account_update'),
			]).catch(() => {})
			if (origin) {
				// First writer wins: origin is set once and never changed.
				await primary
					.prepare(`INSERT OR IGNORE INTO replication_state VALUES ('origin', ?1)`)
					.bind(origin)
					.run()
			}
			// Announcement triggers reference target_account_ids; make sure
			// the lazy column exists before creating them.
			await ensureAnnouncementTable(db)
			const existingRows = await primary
				.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
				.all<{ name: string }>()
			const existing = new Set((existingRows.results ?? []).map((r) => r.name))
			const withScene =
				existing.has('room') && existing.has('subroom') && existing.has('subroom_save')
			const triggers = buildEnqueueTriggers(withScene)
			const triggerDdl = Object.entries(triggers)
				.filter(([table]) => existing.has(table))
				.flatMap(([, ddl]) => ddl)
			if (triggerDdl.length > 0)
				await primary.batch(triggerDdl.map((sql) => primary.prepare(sql)))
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
 *  CF account (`cf:<id>` present in the auth-owned `account` table). */
async function accountExists(db: D1Database, rid: unknown, origin: string): Promise<boolean> {
	if (typeof rid !== 'string' || !rid) return false
	if (await rowExists(db, 'SELECT 1 FROM replicated_accounts WHERE replication_id = ?1', rid))
		return true
	const local = localIdOf(rid, origin)
	return local !== null && rowExists(db, 'SELECT 1 FROM account WHERE account_id = ?1', local)
}

async function roomExists(db: D1Database, rid: unknown, origin: string): Promise<boolean> {
	if (typeof rid !== 'string' || !rid) return false
	if (await rowExists(db, 'SELECT 1 FROM replicated_rooms WHERE replication_id = ?1', rid))
		return true
	const local = localIdOf(rid, origin)
	return local !== null && rowExists(db, 'SELECT 1 FROM room WHERE room_id = ?1', local)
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
	// Unknown entity = peer newer than us (rolling deploy): defer, never
	// reject — rejected is acked by the relay and the event is lost.
	if (!ev.entity || !REPLICATED_ENTITIES[ev.entity])
		return NEVER_REPLICATED.has(ev.entity as string)
			? bad('entity_never_replicated')
			: { idempotencyKey: key, status: 'deferred', reason: 'entity_not_replicated_yet' }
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
			// applying=1 inside the same batch suppresses the enqueue
			// triggers for real-table writes (announcement) — no echo. The
			// flag rolls back with the batch on failure, and D1 serializes
			// writers, so no local write can slip under it.
			await db.batch([
				db.prepare(
					`INSERT INTO replication_state VALUES ('applying', '1')
					 ON CONFLICT(key) DO UPDATE SET value = '1'`
				),
				...writes,
				entityVersionStmt(db, event, event.op === 'delete', now),
				appliedStmt(db, event, 'applied', now),
				db.prepare(
					`INSERT INTO replication_state VALUES ('applying', '0')
					 ON CONFLICT(key) DO UPDATE SET value = '0'`
				),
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
							 version = ?3, origin = ?4, updated_at = ?5,
							 profile_image = COALESCE(?7, profile_image),
							 banner_image = COALESCE(?8, banner_image),
							 is_developer = COALESCE(?9, is_developer),
							 is_moderator = COALESCE(?10, is_moderator),
							 has_plus = COALESCE(?11, has_plus)
							 WHERE replication_id = ?6`
						)
						.bind(
							str(p.displayName, 32) || existing.display_name,
							str(p.email, 254) || existing.email,
							event.version,
							event.origin,
							now,
							event.entityId,
							typeof p.profileImage === 'string' ? p.profileImage.slice(0, 512) : null,
							typeof p.bannerImage === 'string' ? p.bannerImage.slice(0, 512) : null,
							typeof p.isDeveloper === 'boolean' ? (p.isDeveloper ? 1 : 0) : null,
							typeof p.isModerator === 'boolean' ? (p.isModerator ? 1 : 0) : null,
							typeof p.hasPlus === 'boolean' ? (p.hasPlus ? 1 : 0) : null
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
			if (await rowExists(db, 'SELECT 1 FROM account WHERE username_lower = ?1', lower))
				return retry('conflict', 'username_taken_by_other_account')
			return commit([
				db
					.prepare(
						`INSERT INTO replicated_accounts(replication_id, username, username_lower,
						 display_name, email, created_at, cf_account_id, version, origin, updated_at,
						 profile_image, banner_image, is_developer, is_moderator, has_plus)
						 VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`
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
						now,
						typeof p.profileImage === 'string' ? p.profileImage.slice(0, 512) : null,
						typeof p.bannerImage === 'string' ? p.bannerImage.slice(0, 512) : null,
						typeof p.isDeveloper === 'boolean' ? (p.isDeveloper ? 1 : 0) : null,
						typeof p.isModerator === 'boolean' ? (p.isModerator ? 1 : 0) : null,
						typeof p.hasPlus === 'boolean' ? (p.hasPlus ? 1 : 0) : null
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
			if (event.op === 'delete') {
				// Tombstone lands in entity_versions via commit(), so a
				// stale upsert redelivered later cannot resurrect the
				// shadow. Favorites pointing at it go too. The real
				// `room` table is the rooms worker's -- an inbound delete
				// never touches it (same shadow-only rule as upsert).
				return commit([
					db
						.prepare('DELETE FROM replicated_rooms WHERE replication_id = ?1')
						.bind(event.entityId),
					db
						.prepare(
							'DELETE FROM replicated_room_favorites WHERE room_replication_id = ?1'
						)
						.bind(event.entityId),
				])
			}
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
						 creator_replication_id, accessibility, image_name, scene_location,
						 data_blob, max_capacity, created_at, version, origin, updated_at)
						 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
						 ON CONFLICT(replication_id) DO UPDATE SET name = excluded.name,
						 description = excluded.description, accessibility = excluded.accessibility,
						 image_name = excluded.image_name,
						 scene_location = COALESCE(NULLIF(excluded.scene_location, ''), replicated_rooms.scene_location),
						 data_blob = COALESCE(NULLIF(excluded.data_blob, ''), replicated_rooms.data_blob),
						 max_capacity = excluded.max_capacity, version = excluded.version,
						 origin = excluded.origin, updated_at = excluded.updated_at`
					)
					.bind(
						event.entityId,
						str(p.name, 64) || existing?.name || 'Room',
						str(p.description, 2000),
						typeof p.creatorReplicationId === 'string' ? p.creatorReplicationId : null,
						accessibility,
						str(p.imageName, 256),
						str(p.sceneLocation, 256),
						str(p.dataBlob, 1024),
						Number(p.maxCapacity) > 0 ? Number(p.maxCapacity) : 4,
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
		case 'subscription': {
			if (
				!(await accountExists(db, p.subscriberReplicationId, origin)) ||
				!(await accountExists(db, p.subscribedToReplicationId, origin))
			)
				return retry('deferred', 'account_missing')
			if (typeof p.present !== 'boolean') return bad('present_must_be_boolean')
			if (p.subscriberReplicationId === p.subscribedToReplicationId)
				return bad('self_subscription')
			const writes = [
				db
					.prepare(
						`INSERT INTO replicated_subscriptions VALUES (?1, ?2, ?3, ?4, ?5)
						 ON CONFLICT(subscriber_replication_id, subscribed_to_replication_id) DO UPDATE SET
						 present = excluded.present, version = excluded.version,
						 origin = excluded.origin`
					)
					.bind(
						p.subscriberReplicationId,
						p.subscribedToReplicationId,
						p.present ? 1 : 0,
						event.version,
						event.origin
					),
			]
			// Project into the serving table when both ids are CF-local
			// (cf:<id>); VM-origin accounts live in replicated_accounts
			// only, so their rows stay in replicated_subscriptions until
			// those accounts exist locally. applying=1 in the commit
			// batch suppresses the enqueue trigger — no echo.
			const subId = localIdOf(p.subscriberReplicationId, origin)
			const toId = localIdOf(p.subscribedToReplicationId, origin)
			if (subId !== null && toId !== null) {
				writes.push(
					p.present
						? db
								.prepare(
									'INSERT OR IGNORE INTO player_subscription(subscriber_id, subscribed_to_id) VALUES (?1, ?2)'
								)
								.bind(subId, toId)
						: db
								.prepare(
									'DELETE FROM player_subscription WHERE subscriber_id = ?1 AND subscribed_to_id = ?2'
								)
								.bind(subId, toId)
				)
			}
			return commit(writes)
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
	await ensureReplicationTables(db, origin)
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
 * Enqueue a local CF write for the relay. D1 triggers cover table
 * writes; this helper covers non-table sources (KV settings backfill)
 * and tests. Refuses non-allowlisted entities/ops and
 * credential-shaped payloads, exactly like apply.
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
	await ensureReplicationTables(db, origin)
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
	await ensureReplicationTables(db, origin)
	const primary = primaryDb(db)
	const count = async (sql: string): Promise<number> => {
		const row = await primary.prepare(sql).first<{ n: number }>()
		return row?.n ?? 0
	}
	const lamportRow = await primary
		.prepare(`SELECT value FROM replication_state WHERE key = 'lamport'`)
		.first<{ value: string }>()
	const backfillRow = await primary
		.prepare(`SELECT value FROM replication_state WHERE key = 'backfill_done'`)
		.first<{ value: string }>()
	return {
		origin,
		lamport: Number(lamportRow?.value ?? 0) || 0,
		backfillDone: backfillRow?.value === '1',
		enqueueTriggers: await count(
			`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'repl_enqueue_%'`
		),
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

/**
 * One-time snapshot of pre-replication CF rows into the outbox (mirror of
 * the VM's REPL_BACKFILL). Guarded by `backfill_done`; `force` re-emits
 * (peer dedupes/LWWs, but versions advance — operator action only).
 * Dependency order: accounts → rooms → threads → messages → favorites →
 * wishlist → announcements → KV settings, so a relay draining in outbox
 * order rarely defers. Rows whose last writer was the peer (announcements
 * applied from VM into the real table) are skipped — re-emitting them
 * under our origin would echo. Versions for each entity are reserved by
 * advancing the lamport clock first, so a concurrent trigger enqueue can
 * never collide with a snapshot idempotency key; snapshot versions are
 * therefore older than any live write racing the backfill, which is the
 * correct LWW outcome. Missing source tables are skipped (fresh envs).
 */
export async function backfillReplicationSnapshot(
	db: D1Database,
	origin: string,
	options: { force?: boolean; settingsKv?: KVNamespace } = {}
): Promise<{ alreadyDone: boolean; enqueued: Record<string, number>; total: number }> {
	await ensureReplicationTables(db, origin)
	const primary = primaryDb(db)
	const doneRow = await primary
		.prepare(`SELECT value FROM replication_state WHERE key = 'backfill_done'`)
		.first<{ value: string }>()
	if (doneRow?.value === '1' && !options.force)
		return { alreadyDone: true, enqueued: {}, total: 0 }

	const existing = new Set(
		(
			await primary
				.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
				.all<{ name: string }>()
		).results?.map((r) => r.name) ?? []
	)
	const notRemote = (entity: string, idExpr: string): string =>
		`NOT EXISTS (SELECT 1 FROM entity_versions ev WHERE ev.entity = '${entity}'
			AND ev.entity_id = ${idExpr} AND ev.origin <> ${ORIGIN_SQL})`
	// [entity, op, sourceTable, fromClause, where, entityIdSql, payloadSql, orderBy]
	const jobs: Array<[string, string, string, string, string, string, string, string]> = [
		[
			'account', 'upsert', 'account', 'account a',
			`json_extract(a.data, '$.accountId') > 1 AND json_extract(a.data, '$.username') IS NOT NULL`,
			accountIdSql('a'), accountPayloadSql('a'), `json_extract(a.data, '$.accountId')`,
		],
		[
			'room', 'upsert', 'room', 'room r',
			`json_extract(r.data, '$.RoomId') > 1`,
			roomIdSql('r'),
			roomPayloadSql('r', existing.has('subroom') && existing.has('subroom_save')), `json_extract(r.data, '$.RoomId')`,
		],
		[
			'chat_thread', 'upsert', 'message_thread', 'message_thread t', '1',
			threadIdSql('t'), threadPayloadSql('t'), 't.chat_thread_id',
		],
		[
			'chat_message', 'append', 'message', 'message m', 'm.sender_player_id > 1',
			messageIdSql('m'), messagePayloadSql('m'), 'm.chat_message_id',
		],
		[
			'room_favorite', 'set', 'interaction', 'interaction i',
			`i.favorited <> 0 AND ${notRemote('room_favorite', favoriteIdSql('i'))}`,
			favoriteIdSql('i'), favoritePayloadSql('i'), 'i.player_id, i.room_id',
		],
		[
			'subscription', 'set', 'player_subscription', 'player_subscription s',
			`s.subscriber_id > 1 AND s.subscribed_to_id > 1 AND s.subscriber_id <> s.subscribed_to_id AND ${notRemote('subscription', subscriptionIdSql('s'))}`,
			subscriptionIdSql('s'), subscriptionPayloadSql('s', true), 's.subscriber_id, s.subscribed_to_id',
		],
		[
			'wishlist_item', 'set', 'item_wishlist', 'item_wishlist w',
			notRemote('wishlist_item', wishlistIdSql('w')),
			wishlistIdSql('w'), wishlistPayloadSql('w', true), 'w.account_id, w.item_key',
		],
		[
			'announcement', 'upsert', 'announcement', 'announcement a',
			notRemote('announcement', 'CAST(a.announcement_id AS TEXT)'),
			'CAST(a.announcement_id AS TEXT)', announcementPayloadSql('a'), 'a.announcement_id',
		],
	]

	const enqueued: Record<string, number> = {}
	for (const [entity, op, table, from, where, idSql, payloadSql, orderBy] of jobs) {
		if (!existing.has(table)) continue
		if (entity === 'chat_thread' && !existing.has('thread_member')) continue
		const countRow = await primary
			.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where}`)
			.first<{ n: number }>()
		const count = countRow?.n ?? 0
		enqueued[entity] = count
		if (count === 0) continue
		// Reserve [base+1, base+count] before inserting (see header).
		const reserved = await primary
			.prepare(
				`INSERT INTO replication_state VALUES ('lamport', ?1)
				 ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ?1 AS TEXT)
				 RETURNING CAST(value AS INTEGER) AS v`
			)
			.bind(count)
			.first<{ v: number }>()
		const base = reserved!.v - count
		const versionSql = `${base} + ROW_NUMBER() OVER (ORDER BY ${orderBy})`
		await primary.batch([
			primary.prepare(
				`INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				 SELECT '${entity}', ${idSql}, '${op}', ${payloadSql}, ${versionSql}, ${ORIGIN_SQL},
					${ORIGIN_SQL} || ':${entity}:' || (${idSql}) || ':' || (${versionSql}), ${NOW_MS_SQL}
				 FROM ${from} WHERE ${where}`
			),
			primary.prepare(
				`INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				 SELECT '${entity}', ${idSql}, ${versionSql}, ${ORIGIN_SQL}, 0, ${NOW_MS_SQL}
				 FROM ${from} WHERE ${where}
				 ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = 0, updated_at = excluded.updated_at
				 WHERE excluded.version > entity_versions.version`
			),
		])
	}

	// Settings live in KV (`player:<id>` → {key: value}); snapshot them too.
	// Live settings writes still do not enqueue (no D1 in those workers).
	if (options.settingsKv) {
		let settingsCount = 0
		let cursor: string | undefined
		do {
			const page = await options.settingsKv.list({ prefix: 'player:', cursor })
			for (const key of page.keys) {
				const accountId = Number(key.name.slice('player:'.length))
				if (!Number.isInteger(accountId) || accountId <= 1) continue
				const bag = await options.settingsKv.get<Record<string, unknown>>(key.name, 'json')
				if (!bag || typeof bag !== 'object') continue
				for (const [settingKey, value] of Object.entries(bag)) {
					if (!settingKey || settingKey.length > 128) continue
					await enqueueReplicationEvent(
						db,
						origin,
						'settings',
						`${origin}:${accountId}|${settingKey}`,
						'set',
						{ accountReplicationId: `${origin}:${accountId}`, key: settingKey, value }
					)
					settingsCount++
				}
			}
			cursor = page.list_complete ? undefined : page.cursor
		} while (cursor)
		enqueued.settings = settingsCount
	}

	await primary
		.prepare(
			`INSERT INTO replication_state VALUES ('backfill_done', '1')
			 ON CONFLICT(key) DO UPDATE SET value = '1'`
		)
		.run()
	const total = Object.values(enqueued).reduce((sum, n) => sum + n, 0)
	return { alreadyDone: false, enqueued, total }
}
