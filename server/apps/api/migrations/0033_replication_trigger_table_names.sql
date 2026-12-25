-- Lane D zero-loss fix (2026-12-25): replication enqueue triggers were
-- built against tables `accounts`/`rooms`, but prod renamed them to
-- `account`/`room` (auth/rooms migration 0005), so account+room writes
-- never enqueued and backfill skipped both (CMO missing room 47 and
-- every post-seed account). The api worker now installs corrected
-- triggers lazily in ensureReplicationTables (replication-db.ts
-- buildEnqueueTriggers, incl. subroom scene triggers); drop any stale
-- copies so the next authenticated /replication/* call (relay poll)
-- reinstalls the corrected set. Dropping is safe: outbox rows already
-- queued are untouched, and reinstall happens before any apply/outbox
-- read in the same request.
DROP TRIGGER IF EXISTS repl_enqueue_account_insert;
DROP TRIGGER IF EXISTS repl_enqueue_account_update;
DROP TRIGGER IF EXISTS repl_enqueue_room_insert;
DROP TRIGGER IF EXISTS repl_enqueue_room_update;
DROP TRIGGER IF EXISTS repl_enqueue_subroom_insert;
DROP TRIGGER IF EXISTS repl_enqueue_subroom_update;
DROP TRIGGER IF EXISTS repl_enqueue_subroom_delete;
DROP TRIGGER IF EXISTS repl_enqueue_favorite_insert;
DROP TRIGGER IF EXISTS repl_enqueue_favorite_update;
DROP TRIGGER IF EXISTS repl_enqueue_thread_insert;
DROP TRIGGER IF EXISTS repl_enqueue_thread_update;
DROP TRIGGER IF EXISTS repl_enqueue_thread_member_insert;
DROP TRIGGER IF EXISTS repl_enqueue_thread_member_delete;
DROP TRIGGER IF EXISTS repl_enqueue_message_insert;
DROP TRIGGER IF EXISTS repl_enqueue_wishlist_insert;
DROP TRIGGER IF EXISTS repl_enqueue_wishlist_update;
DROP TRIGGER IF EXISTS repl_enqueue_wishlist_delete;
DROP TRIGGER IF EXISTS repl_enqueue_announcement_insert;
DROP TRIGGER IF EXISTS repl_enqueue_announcement_update;
DROP TRIGGER IF EXISTS repl_enqueue_announcement_delete;
