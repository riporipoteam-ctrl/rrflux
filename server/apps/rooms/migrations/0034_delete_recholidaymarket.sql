-- Delete RecHolidayMarket (RoomId 47) for good (2026-12-25, Ripoyt's
-- go-ahead). Reverses the 0029-0033 seed/repair/co-owner chain: the room,
-- its subrooms (5200 HolidayMarket, 5201 RecCenter) and their saves and
-- permission overrides, tags, every player's interaction (cheer/favorite/
-- visit), bans + ban history, leaderboard definitions, live instances and
-- presence rows pointing at it. Roles live inside the room blob, so they
-- die with the room row -- there is no roles table to clean.
--
-- Safety / idempotency:
-- * The room row is deleted FIRST and only when RoomId 47 is actually
--   RecHolidayMarket. Every related-table delete below is then guarded by
--   "no room 47 exists": if 47 was already deleted (re-run, or a partial
--   earlier cleanup) orphans are still swept, but if id 47 has since been
--   reused by a different live room, nothing of that room's is touched.
-- * Deleting the room first also keeps replication clean: the subroom
--   delete triggers (api replication-db) re-emit the parent room only
--   while it exists, so no room/upsert is enqueued after the room/delete
--   tombstone the room delete itself fires (repl_enqueue_room_delete).
-- * Only rooms-owned tables are named. Tables owned by other workers
--   (room_comment, event, image, report, econ room_*, list_item, ...) may
--   not exist in a rooms-only database, so naming them here would break
--   fresh installs; the api-side replicated shadows are cleaned by api
--   migration 0035, and history/econ rows are deliberately left alone.
-- * Re-running this file is a no-op once the room and its rows are gone.

DELETE FROM room WHERE room_id = 47 AND name = 'RecHolidayMarket';

-- Saves / permission overrides are keyed by subroom, so sweep them while
-- the subroom rows still say which ids belonged to room 47; the IN (5200,
-- 5201) arm also catches orphaned rows whose subroom is already gone
-- (guarded so a 5200/5201 now owned by another room is never touched).
DELETE FROM subroom_save
WHERE NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47)
  AND (
    sub_room_id IN (SELECT sub_room_id FROM subroom WHERE room_id = 47)
    OR (
      sub_room_id IN (5200, 5201)
      AND NOT EXISTS (
        SELECT 1 FROM subroom
        WHERE subroom.sub_room_id = subroom_save.sub_room_id
      )
    )
  );

DELETE FROM subroom_permission
WHERE NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47)
  AND (
    sub_room_id IN (SELECT sub_room_id FROM subroom WHERE room_id = 47)
    OR (
      sub_room_id IN (5200, 5201)
      AND NOT EXISTS (
        SELECT 1 FROM subroom
        WHERE subroom.sub_room_id = subroom_permission.sub_room_id
      )
    )
  );

DELETE FROM subroom
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

DELETE FROM room_tag
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

DELETE FROM interaction
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

DELETE FROM room_ban
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

DELETE FROM room_ban_history
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

DELETE FROM room_leaderboard
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

-- Live sessions and presence in a deleted room: transient rows, but left
-- behind they would keep showing players inside a room nobody can open.
DELETE FROM room_instance
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);

DELETE FROM presence
WHERE room_id = 47
  AND NOT EXISTS (SELECT 1 FROM room WHERE room_id = 47);
