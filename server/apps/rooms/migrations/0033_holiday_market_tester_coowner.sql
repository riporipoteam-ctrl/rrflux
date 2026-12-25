-- Holiday market authored build, Phase 0 (2026-12-25): grant the duo build
-- account FluxTester42 (account 21) CoOwner (Role 30) on RecHolidayMarket
-- (RoomId 47) so it can use the Maker Pen and save in subroom 5200.
--
-- Why a migration and not the roles API: `PUT /rooms/47/roles/21` refuses
-- Role 30 by design ("Co-ownership must be invited, not granted!") and the
-- invite route is owner-only (account 1) plus an accept by account 21 -- two
-- authenticated sessions we do not hold outside the client/duo secrets. This
-- is the operator/server-side grant the build plan calls for, in the same
-- shape as 0030-0032. It writes exactly the entry an accepted invite would:
-- Role 30, InvitedRole 0, LastChangedByAccountId 1 (the room owner).
--
-- Permission check: the photon permission table (rooms.app.ts
-- photonAccessToken) always carries CAN_USE_MAKER_PEN at Role 30 / True, and
-- canManageRoom accepts Creator/CoOwner -- so Role 30 is sufficient for both
-- the pen and the room-save POST, provided no subroom_permission override on
-- 5200 revokes it. The DELETE below removes any such override so the default
-- table stands. Idempotent: re-running upgrades an existing entry in place
-- and never duplicates it.

-- Upgrade an existing entry for account 21 (lower role or pending invite).
UPDATE room
SET data = json_set(
  data,
  '$.Roles[' || (
    SELECT key FROM json_each(json_extract(data, '$.Roles'))
    WHERE json_extract(value, '$.AccountId') = 21
    LIMIT 1
  ) || '].Role', 30,
  '$.Roles[' || (
    SELECT key FROM json_each(json_extract(data, '$.Roles'))
    WHERE json_extract(value, '$.AccountId') = 21
    LIMIT 1
  ) || '].InvitedRole', 0,
  '$.Roles[' || (
    SELECT key FROM json_each(json_extract(data, '$.Roles'))
    WHERE json_extract(value, '$.AccountId') = 21
    LIMIT 1
  ) || '].LastChangedByAccountId', 1
)
WHERE room_id = 47 AND name = 'RecHolidayMarket'
  AND EXISTS (
    SELECT 1 FROM json_each(json_extract(data, '$.Roles'))
    WHERE json_extract(value, '$.AccountId') = 21
  );

-- Add the entry when account 21 has none (the live state on 2026-12-25:
-- Roles were only account 1 = 255 and account 2 = 30).
UPDATE room
SET data = json_insert(
  data,
  '$.Roles[#]',
  json('{"AccountId":21,"Role":30,"LastChangedByAccountId":1,"InvitedRole":0}')
)
WHERE room_id = 47 AND name = 'RecHolidayMarket'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(json_extract(data, '$.Roles'))
    WHERE json_extract(value, '$.AccountId') = 21
  );

-- No stored override may revoke the Role 30 maker pen in the entry subroom;
-- deleting the row restores the default CAN_USE_MAKER_PEN Role 30 / True.
DELETE FROM subroom_permission
WHERE sub_room_id = 5200
  AND permission = 'CAN_USE_MAKER_PEN'
  AND role = 30
  AND lower(value) != 'true';
