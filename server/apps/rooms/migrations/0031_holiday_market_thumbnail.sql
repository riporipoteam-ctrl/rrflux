-- v88 Lane 2: RecHolidayMarket (RoomId 47) proper holiday thumbnail + detail repair.
--
-- Diagnosis (2026-12-24): the seeded room blob is field-for-field the same shape
-- as the known-good RecCenter/Bowling rows (Accessibility 1, PublishState 0,
-- IsRRO true, Supports* all true, MaxPlayers 12, Roles, Stats, PromoImages [],
-- LoadScreens []), and GET /rooms/:id hydrates SubRooms/Tags/Stats the same way
-- for every room. The one real divergence was ImageName 'RecCenter.jpg', so the
-- Explore tile and the detail hero showed the REC CENTER art. The blank
-- detail page Ripoyt screenshotted is the client's slow detail load (Bowling
-- detail in duo took ~135s to title, ~175s to JOIN) compounded by the blown
-- Cloudflare quota that day -- not a missing JOIN field. Do not "fix"
-- PublishState: 0 is what every working seed room carries in this schema.
--
-- This migration points the room at its own bundled holiday thumbnail
-- (img worker: static/RecHolidayMarket.jpg, cropped from the existing North
-- Pole FM master art) and re-asserts the public/detail fields idempotently so
-- a drifted prod row is repaired in the same pass. Description is normalised
-- to the ImportRooms.json spelling (plain hyphen, no em dash divergence).
UPDATE room
SET data = json_set(
	data,
	'$.ImageName', 'RecHolidayMarket.jpg',
	'$.Description', 'Winter Wonderland holiday market - snow UI season in Flux Rec.',
	'$.Accessibility', 1,
	'$.ExcludeFromLists', json('false'),
	'$.ExcludeFromSearch', json('false')
)
WHERE room_id = 47 AND name = 'RecHolidayMarket';

-- Re-assert the joinable subroom + tag (no-ops when 0030 already landed them).
INSERT OR IGNORE INTO subroom (sub_room_id, room_id, data) VALUES (5200, 47, '{"SubRoomId":5200,"RoomId":47,"CreatorAccountId":null,"UnitySceneId":"cbad71af-0831-44d8-b8ef-69edafa841f6","Name":"Home","LastModeratedSaveModerationState":0,"IsSandbox":false,"MaxPlayers":12,"Accessibility":1,"ShouldAutoStageSaves":true,"StagedSubRoomDataSaveId":null}');
INSERT OR IGNORE INTO room_tag (room_id, tag, type, is_primary_genre) VALUES (47, 'rro', 2, 0);
