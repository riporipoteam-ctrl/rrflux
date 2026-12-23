-- VM ⇄ CF outbox replication (vm-server/CF-REPLICATION.md), CF side.
-- Mirror of SCHEMA_DDL in src/replication-db.ts — the worker also creates
-- these lazily/idempotently, so nothing depends on this migration having
-- run. Announcement events map onto the real `announcement` table; every
-- other entity lands in a replicated_* shadow table keyed by replication
-- id (accounts/rooms/chat tables are owned by other workers).
CREATE TABLE IF NOT EXISTS outbox(
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	entity TEXT NOT NULL, entity_id TEXT NOT NULL, op TEXT NOT NULL,
	payload TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
	delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(delivered_at, id);
CREATE TABLE IF NOT EXISTS applied_events(
	idempotency_key TEXT PRIMARY KEY, entity TEXT NOT NULL,
	entity_id TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	result TEXT NOT NULL, applied_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS entity_versions(
	entity TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL,
	origin TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL, PRIMARY KEY(entity, entity_id));
CREATE TABLE IF NOT EXISTS replication_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS replicated_accounts(
	replication_id TEXT PRIMARY KEY, username TEXT NOT NULL,
	username_lower TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
	email TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
	cf_account_id INTEGER, version INTEGER NOT NULL, origin TEXT NOT NULL,
	updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS replicated_settings(
	account_replication_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
	version INTEGER NOT NULL, origin TEXT NOT NULL,
	PRIMARY KEY(account_replication_id, key));
CREATE TABLE IF NOT EXISTS replicated_rooms(
	replication_id TEXT PRIMARY KEY, name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '', creator_replication_id TEXT,
	accessibility INTEGER NOT NULL DEFAULT 1, image_name TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS replicated_room_favorites(
	account_replication_id TEXT NOT NULL, room_replication_id TEXT NOT NULL,
	present INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	PRIMARY KEY(account_replication_id, room_replication_id));
CREATE TABLE IF NOT EXISTS replicated_chat_threads(
	replication_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '',
	created_by_replication_id TEXT, member_replication_ids TEXT NOT NULL DEFAULT '[]',
	created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS replicated_chat_messages(
	replication_id TEXT PRIMARY KEY, thread_replication_id TEXT NOT NULL,
	account_replication_id TEXT NOT NULL, body TEXT NOT NULL,
	created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_repl_messages_thread
	ON replicated_chat_messages(thread_replication_id, created_at);
CREATE TABLE IF NOT EXISTS replicated_wishlist_items(
	account_replication_id TEXT NOT NULL, item_key TEXT NOT NULL,
	present INTEGER NOT NULL, item TEXT NOT NULL DEFAULT '{}',
	version INTEGER NOT NULL, origin TEXT NOT NULL,
	PRIMARY KEY(account_replication_id, item_key));
