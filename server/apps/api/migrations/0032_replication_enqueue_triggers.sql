-- CF write enqueue for VM ⇄ CF replication (vm-server/CF-REPLICATION.md).
-- Same DDL the api worker installs lazily in ensureReplicationTables
-- (replication-db.ts ENQUEUE_TRIGGERS); a test asserts the names match.
-- Preconditions: migration 0031 applied, and the source tables exist
-- (accounts/rooms/interaction/message/message_thread/thread_member/
-- item_wishlist/announcement incl. announcement.target_account_ids,
-- which the api worker adds lazily — deploy it once before applying).
-- Origin defaults to 'cf' via replication_state; set that row before
-- applying if this deployment uses a different REPL_ORIGIN (never change
-- it afterwards). Triggers enqueue only replicated-field changes and
-- stay silent while replication_state.applying='1' (inbound apply).
-- settings has no trigger: it lives in KV, not D1 (see CF-REPLICATION.md).

CREATE TRIGGER IF NOT EXISTS repl_enqueue_account_insert AFTER INSERT ON accounts
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (json_extract(NEW.data, '$.accountId') > 1 AND json_extract(NEW.data, '$.username') IS NOT NULL)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'account', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.accountId'), 'upsert', json_object('username', json_extract(NEW.data, '$.username'),
		'displayName', COALESCE(json_extract(NEW.data, '$.displayName'), json_extract(NEW.data, '$.username')),
		'email', COALESCE(json_extract(NEW.data, '$.email'), ''),
		'createdAt', COALESCE(CAST(strftime('%s', json_extract(NEW.data, '$.createdAt')) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':account:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.accountId')) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'account', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.accountId'), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_account_update AFTER UPDATE OF data ON accounts
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (json_extract(NEW.data, '$.accountId') > 1 AND (json_extract(NEW.data, '$.username') IS NOT json_extract(OLD.data, '$.username') OR json_extract(NEW.data, '$.displayName') IS NOT json_extract(OLD.data, '$.displayName') OR json_extract(NEW.data, '$.email') IS NOT json_extract(OLD.data, '$.email')))
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'account', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.accountId'), 'upsert', json_object('username', json_extract(NEW.data, '$.username'),
		'displayName', COALESCE(json_extract(NEW.data, '$.displayName'), json_extract(NEW.data, '$.username')),
		'email', COALESCE(json_extract(NEW.data, '$.email'), ''),
		'createdAt', COALESCE(CAST(strftime('%s', json_extract(NEW.data, '$.createdAt')) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':account:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.accountId')) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'account', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.accountId'), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_room_insert AFTER INSERT ON rooms
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (json_extract(NEW.data, '$.RoomId') > 1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'room', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.RoomId'), 'upsert', json_object('name', json_extract(NEW.data, '$.Name'),
		'description', COALESCE(json_extract(NEW.data, '$.Description'), ''),
		'creatorReplicationId', CASE WHEN json_extract(NEW.data, '$.CreatorAccountId') > 1
			THEN COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.CreatorAccountId') END,
		'accessibility', COALESCE(json_extract(NEW.data, '$.Accessibility'), 1),
		'imageName', COALESCE(json_extract(NEW.data, '$.ImageName'), ''),
		'createdAt', COALESCE(CAST(strftime('%s', json_extract(NEW.data, '$.CreatedAt')) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':room:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.RoomId')) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'room', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.RoomId'), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_room_update AFTER UPDATE OF data ON rooms
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (json_extract(NEW.data, '$.RoomId') > 1 AND (json_extract(NEW.data, '$.Name') IS NOT json_extract(OLD.data, '$.Name') OR json_extract(NEW.data, '$.Description') IS NOT json_extract(OLD.data, '$.Description') OR json_extract(NEW.data, '$.CreatorAccountId') IS NOT json_extract(OLD.data, '$.CreatorAccountId') OR json_extract(NEW.data, '$.Accessibility') IS NOT json_extract(OLD.data, '$.Accessibility') OR json_extract(NEW.data, '$.ImageName') IS NOT json_extract(OLD.data, '$.ImageName')))
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'room', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.RoomId'), 'upsert', json_object('name', json_extract(NEW.data, '$.Name'),
		'description', COALESCE(json_extract(NEW.data, '$.Description'), ''),
		'creatorReplicationId', CASE WHEN json_extract(NEW.data, '$.CreatorAccountId') > 1
			THEN COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.CreatorAccountId') END,
		'accessibility', COALESCE(json_extract(NEW.data, '$.Accessibility'), 1),
		'imageName', COALESCE(json_extract(NEW.data, '$.ImageName'), ''),
		'createdAt', COALESCE(CAST(strftime('%s', json_extract(NEW.data, '$.CreatedAt')) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':room:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.RoomId')) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'room', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || json_extract(NEW.data, '$.RoomId'), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_favorite_insert AFTER INSERT ON interaction
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (NEW.favorited <> 0)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'room_favorite', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id || '|' || COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id, 'set', json_object('accountReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id,
		'roomReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id,
		'present', CASE WHEN NEW.favorited THEN json('true') ELSE json('false') END), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':room_favorite:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id || '|' || COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'room_favorite', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id || '|' || COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_favorite_update AFTER UPDATE OF favorited ON interaction
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (NEW.favorited IS NOT OLD.favorited)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'room_favorite', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id || '|' || COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id, 'set', json_object('accountReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id,
		'roomReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id,
		'present', CASE WHEN NEW.favorited THEN json('true') ELSE json('false') END), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':room_favorite:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id || '|' || COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'room_favorite', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.player_id || '|' || COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.room_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_thread_insert AFTER INSERT ON message_thread
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id, 'upsert', json_object('name', COALESCE(NEW.chat_thread_name, ''),
		'createdByReplicationId', NULL,
		'memberReplicationIds', (SELECT COALESCE(json_group_array(COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || player_id), '[]')
			FROM thread_member WHERE chat_thread_id = NEW.chat_thread_id),
		'createdAt', COALESCE(CAST(strftime('%s', NEW.created_at) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':chat_thread:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_thread_update AFTER UPDATE OF chat_thread_name ON message_thread
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (NEW.chat_thread_name IS NOT OLD.chat_thread_name)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id, 'upsert', json_object('name', COALESCE(NEW.chat_thread_name, ''),
		'createdByReplicationId', NULL,
		'memberReplicationIds', (SELECT COALESCE(json_group_array(COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || player_id), '[]')
			FROM thread_member WHERE chat_thread_id = NEW.chat_thread_id),
		'createdAt', COALESCE(CAST(strftime('%s', NEW.created_at) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':chat_thread:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_thread_member_insert AFTER INSERT ON thread_member
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (EXISTS (SELECT 1 FROM message_thread WHERE chat_thread_id = NEW.chat_thread_id))
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id, 'upsert', json_object('name', COALESCE((SELECT chat_thread_name FROM message_thread WHERE chat_thread_id = NEW.chat_thread_id), ''),
		'createdByReplicationId', NULL,
		'memberReplicationIds', (SELECT COALESCE(json_group_array(COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || player_id), '[]')
			FROM thread_member WHERE chat_thread_id = NEW.chat_thread_id),
		'createdAt', COALESCE(CAST(strftime('%s', (SELECT created_at FROM message_thread WHERE chat_thread_id = NEW.chat_thread_id)) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':chat_thread:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_thread_member_delete AFTER DELETE ON thread_member
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (EXISTS (SELECT 1 FROM message_thread WHERE chat_thread_id = OLD.chat_thread_id))
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.chat_thread_id, 'upsert', json_object('name', COALESCE((SELECT chat_thread_name FROM message_thread WHERE chat_thread_id = OLD.chat_thread_id), ''),
		'createdByReplicationId', NULL,
		'memberReplicationIds', (SELECT COALESCE(json_group_array(COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || player_id), '[]')
			FROM thread_member WHERE chat_thread_id = OLD.chat_thread_id),
		'createdAt', COALESCE(CAST(strftime('%s', (SELECT created_at FROM message_thread WHERE chat_thread_id = OLD.chat_thread_id)) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':chat_thread:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.chat_thread_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'chat_thread', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.chat_thread_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_message_insert AFTER INSERT ON message
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (NEW.sender_player_id > 1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'chat_message', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_message_id, 'append', json_object('threadReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_thread_id,
		'accountReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.sender_player_id,
		'body', CASE WHEN json_valid(NEW.contents)
			THEN COALESCE(CAST(json_extract(NEW.contents, '$.Data') AS TEXT), NEW.contents)
			ELSE NEW.contents END,
		'createdAt', COALESCE(CAST(strftime('%s', NEW.time_sent) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':chat_message:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_message_id) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'chat_message', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.chat_message_id, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_wishlist_insert AFTER INSERT ON item_wishlist
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'wishlist_item', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id || '|' || NEW.item_key, 'set', json_object('accountReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id,
		'itemKey', NEW.item_key,
		'present', json('true'),
		'item', CASE WHEN json_valid(NEW.payload) THEN json(NEW.payload) ELSE json('{}') END), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':wishlist_item:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id || '|' || NEW.item_key) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'wishlist_item', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id || '|' || NEW.item_key, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_wishlist_update AFTER UPDATE OF payload ON item_wishlist
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (NEW.payload IS NOT OLD.payload)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'wishlist_item', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id || '|' || NEW.item_key, 'set', json_object('accountReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id,
		'itemKey', NEW.item_key,
		'present', json('true'),
		'item', CASE WHEN json_valid(NEW.payload) THEN json(NEW.payload) ELSE json('{}') END), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':wishlist_item:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id || '|' || NEW.item_key) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'wishlist_item', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.account_id || '|' || NEW.item_key, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_wishlist_delete AFTER DELETE ON item_wishlist
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'wishlist_item', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.account_id || '|' || OLD.item_key, 'set', json_object('accountReplicationId', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.account_id,
		'itemKey', OLD.item_key,
		'present', json('false'),
		'item', CASE WHEN json_valid(OLD.payload) THEN json(OLD.payload) ELSE json('{}') END), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':wishlist_item:' || (COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.account_id || '|' || OLD.item_key) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'wishlist_item', COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || OLD.account_id || '|' || OLD.item_key, CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_announcement_insert AFTER INSERT ON announcement
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'announcement', CAST(NEW.announcement_id AS TEXT), 'upsert', json_object('announcementId', NEW.announcement_id,
		'title', NEW.title, 'body', NEW.body,
		'imageName', COALESCE(NEW.image_name, ''),
		'linkUri', COALESCE(NEW.link_uri, ''), 'linkLabel', COALESCE(NEW.link_label, ''),
		'createdByReplicationId', CASE WHEN NEW.created_by > 1
			THEN COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.created_by END,
		'targetReplicationIds', CASE
			WHEN json_valid(NEW.target_account_ids) AND json_type(NEW.target_account_ids) = 'array'
			THEN (SELECT COALESCE(json_group_array(COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || CAST(value AS INTEGER)), '[]')
				FROM json_each(NEW.target_account_ids))
			ELSE json('[]') END,
		'createdAt', COALESCE(CAST(strftime('%s', NEW.created_at) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':announcement:' || (CAST(NEW.announcement_id AS TEXT)) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'announcement', CAST(NEW.announcement_id AS TEXT), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_announcement_update AFTER UPDATE ON announcement
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body OR NEW.image_name IS NOT OLD.image_name OR NEW.link_uri IS NOT OLD.link_uri OR NEW.link_label IS NOT OLD.link_label OR NEW.target_account_ids IS NOT OLD.target_account_ids)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'announcement', CAST(NEW.announcement_id AS TEXT), 'upsert', json_object('announcementId', NEW.announcement_id,
		'title', NEW.title, 'body', NEW.body,
		'imageName', COALESCE(NEW.image_name, ''),
		'linkUri', COALESCE(NEW.link_uri, ''), 'linkLabel', COALESCE(NEW.link_label, ''),
		'createdByReplicationId', CASE WHEN NEW.created_by > 1
			THEN COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || NEW.created_by END,
		'targetReplicationIds', CASE
			WHEN json_valid(NEW.target_account_ids) AND json_type(NEW.target_account_ids) = 'array'
			THEN (SELECT COALESCE(json_group_array(COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':' || CAST(value AS INTEGER)), '[]')
				FROM json_each(NEW.target_account_ids))
			ELSE json('[]') END,
		'createdAt', COALESCE(CAST(strftime('%s', NEW.created_at) AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000)), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':announcement:' || (CAST(NEW.announcement_id AS TEXT)) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'announcement', CAST(NEW.announcement_id AS TEXT), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;

CREATE TRIGGER IF NOT EXISTS repl_enqueue_announcement_delete AFTER DELETE ON announcement
		WHEN COALESCE((SELECT value FROM replication_state WHERE key = 'applying'), '0') <> '1' AND (1)
		BEGIN
			INSERT INTO replication_state VALUES ('lamport', '1')
				ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
			INSERT INTO outbox(entity, entity_id, op, payload, version, origin, idempotency_key, created_at)
				SELECT 'announcement', CAST(OLD.announcement_id AS TEXT), 'delete', json_object('announcementId', OLD.announcement_id), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'),
					COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf') || ':announcement:' || (CAST(OLD.announcement_id AS TEXT)) || ':' || (SELECT value FROM replication_state WHERE key = 'lamport'),
					CAST(strftime('%s', 'now') AS INTEGER) * 1000;
			INSERT INTO entity_versions(entity, entity_id, version, origin, deleted, updated_at)
				SELECT 'announcement', CAST(OLD.announcement_id AS TEXT), CAST((SELECT value FROM replication_state WHERE key = 'lamport') AS INTEGER), COALESCE((SELECT value FROM replication_state WHERE key = 'origin'), 'cf'), 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000
				ON CONFLICT(entity, entity_id) DO UPDATE SET version = excluded.version,
					origin = excluded.origin, deleted = excluded.deleted, updated_at = excluded.updated_at;
		END;
