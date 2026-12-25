-- Room delete replication + RecHolidayMarket (RoomId 47) tombstone
-- (2026-12-25, Ripoyt's go-ahead; rooms migration 0034 deletes the room).
--
-- `room` now replicates 'delete' as well as 'upsert' (replication-db.ts
-- REPLICATED_ENTITIES + repl_enqueue_room_delete trigger, installed
-- lazily by ensureReplicationTables on the next authenticated
-- /replication/* call -- drop any stale copy so reinstall is clean,
-- same pattern as 0033/0034).
--
-- The explicit cf:47 tombstone below is belt-and-braces for ordering:
-- whichever of rooms 0034 / this migration lands first, and whether or
-- not the delete trigger was installed when the room row went, exactly
-- one room/delete for cf:47 ends up in the outbox with a lamport version
-- after every upsert queued before it, so the VM removes its copy and a
-- stale upsert redelivered later cannot resurrect it. If the trigger
-- already enqueued the delete (or it was already delivered -- acked
-- outbox rows are kept, and entity_versions carries deleted = 1), this
-- is a no-op. Re-running the file is likewise a no-op.
--
-- Deploy order that keeps the tombstone last: deploy the api worker
-- (trigger installs on the next relay poll), apply rooms 0034, then
-- apply this migration. Applying this first also works provided no
-- room-47 write lands between it and rooms 0034.
--
-- The CREATE TABLE IF NOT EXISTS block mirrors 0031 / replication-db.ts
-- SCHEMA_DDL so this file also applies cleanly before 0031 or before the
-- worker's lazy install has ever run.

DROP TRIGGER IF EXISTS repl_enqueue_room_delete;

CREATE TABLE IF NOT EXISTS outbox(
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	entity TEXT NOT NULL, entity_id TEXT NOT NULL, op TEXT NOT NULL,
	payload TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
	delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(delivered_at, id);
CREATE TABLE IF NOT EXISTS entity_versions(
	entity TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL,
	origin TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL, PRIMARY KEY(entity, entity_id));
CREATE TABLE IF NOT EXISTS replication_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS replicated_rooms(
	replication_id TEXT PRIMARY KEY, name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '', creator_replication_id TEXT,
	accessibility INTEGER NOT NULL DEFAULT 1, image_name TEXT NOT NULL DEFAULT '',
	scene_location TEXT NOT NULL DEFAULT '', data_blob TEXT NOT NULL DEFAULT '',
	max_capacity INTEGER NOT NULL DEFAULT 4,
	created_at INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS replicated_room_favorites(
	account_replication_id TEXT NOT NULL, room_replication_id TEXT NOT NULL,
	present INTEGER NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
	PRIMARY KEY(account_replication_id, room_replication_id));

-- Enqueue the cf:47 tombstone (origin read from replication_state,
-- default 'cf', exactly like the enqueue triggers) unless one is
-- already queued/delivered or the entity is already tombstoned.
INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
SELECT
	'room',
	COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47',
	'delete',
	json_object('roomId', 47, 'name', 'RecHolidayMarket'),
	COALESCE(CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), 0) + 1,
	COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
	COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf')
		|| ':room:'
		|| COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47:'
		|| (COALESCE(CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), 0) + 1),
	CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (
		SELECT 1 FROM outbox
		WHERE entity = 'room' AND op = 'delete'
			AND entity_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47'
	)
	AND NOT EXISTS (
		SELECT 1 FROM entity_versions
		WHERE entity = 'room' AND deleted = 1
			AND entity_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47'
	);

-- Record the tombstone in entity_versions at the queued delete's
-- version (never downgrading a newer version, e.g. a recreated room).
INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
SELECT
	'room',
	COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47',
	(SELECT MAX(version) FROM outbox
		WHERE entity = 'room' AND op = 'delete'
			AND entity_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47'),
	COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
	1,
	CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (
	SELECT 1 FROM outbox
	WHERE entity = 'room' AND op = 'delete'
		AND entity_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47'
)
ON CONFLICT(entity, entity_id) DO UPDATE SET
	version = excluded.version,
	origin = excluded.origin,
	deleted = 1,
	updated_at = excluded.updated_at
WHERE excluded.version >= entity_versions.version;

-- Advance the lamport clock past the tombstone so the next local
-- enqueue orders after it (no idempotency-key collision either).
INSERT INTO replication_state(key, value)
SELECT 'lamport', CAST(MAX(version) AS TEXT) FROM outbox
WHERE entity = 'room' AND op = 'delete'
	AND entity_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47'
HAVING MAX(version) IS NOT NULL
ON CONFLICT(key) DO UPDATE SET
	value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT);

-- CF-side replicated shadows of the deleted room go too; favorites
-- pointing at cf:47 would otherwise keep resolving to a dead room.
DELETE FROM replicated_rooms
WHERE replication_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47';
DELETE FROM replicated_room_favorites
WHERE room_replication_id = COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':47';
