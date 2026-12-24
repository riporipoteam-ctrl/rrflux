-- Holiday snow market (v88 lane 3): give RecHolidayMarket real snow.
--
-- Evidence (2026-12-24): there is NO holiday/winter Rec Center scene in the
-- 2026 build to switch on. The iOS IPA + Quest APK globalgamemanagers list
-- 91 .unity scenes with exactly one Rec Center scene
-- (Assets/Activities/LockerRoom/Scenes/reccenter.unity) and zero
-- winter/holiday/christmas scenes; the iOS + Android Addressables
-- catalog.bin files contain zero HolidayRecCenter / ChristmasRecCenter /
-- RecHolidayMarket / WinterWonderland / HolidayMarket entries. The
-- decorated Rec Center of Christmas 2021 / Dec 2025 was seasonal build
-- content, stripped from the March 2026 build. The original
-- ^WinterWonderland / ^RecHolidayMarket was an authored UGC room
-- (creator shops in the Holiday Market subroom, WinterFest subroom),
-- i.e. a room save on the MakerRoom sandbox scene -- which is the
-- mechanism reproduced here, honestly, with assets that exist.
--
-- What this does: RecHolidayMarket's entry subroom (5200) stops being a
-- bare RecCenter-scene clone (no save, no snow) and becomes the authored
-- snow save already shipped and loadable as SkiLodgeTemplate
-- (MakerRoom UnitySceneId a75f7547-..., scene blob
-- 2026-09-20/d0ac68ad-..., room blob 2026-09-20/7ee6e468-..., recovered
-- by 0023): a snow-covered ski lodge with slopes. The RecCenter scene
-- stays available as the second subroom (5201, "RecCenter"), matching
-- the original two-subroom WinterWonderland layout. Server-side only:
-- same save loads on Windows, Quest and iOS; no client patch, no extra
-- per-player requests beyond the one blob download every saved room
-- already makes. Idempotent.

-- Room description: say what players actually enter.
UPDATE room
SET data = json_set(
  data,
  '$.Description',
  'Winter Wonderland holiday market - a snow-covered ski lodge market with slopes, plus the Rec Center next door. Snow UI season in Flux Rec.'
)
WHERE room_id = 47 AND name = 'RecHolidayMarket';

-- Entry subroom 5200: MakerRoom sandbox scene + authored snow save.
-- json_set on the existing row keeps every other field the client expects.
UPDATE subroom
SET data = json_set(
  data,
  '$.Name', 'HolidayMarket',
  '$.UnitySceneId', 'a75f7547-79eb-47c6-8986-6767abcb4f92',
  '$.IsSandbox', json('true'),
  '$.CreatorAccountId', 1,
  '$.RoomDataBlob', '2026-09-20/7ee6e468-4a4e-42e9-b592-98e1357c128c',
  '$.DataSavedAt', '2026-09-20T00:26:28.166Z',
  '$.PersistenceVersion', 227,
  '$.InventionUsage', 'CAE='
)
WHERE sub_room_id = 5200 AND room_id = 47;

-- The snow scene save itself, cloned by reference from SkiLodgeTemplate
-- (same blob key + hash 0023 recovered; blob bytes live in the CDN
-- bucket, exactly as a room clone re-points CurrentSave at the copy).
INSERT INTO subroom_save (sub_room_id, data)
SELECT 5200, '{"UnitySubAssets":[],"ReferencedUnityAssets":[],"DataBlob":"2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca","DataBlobHash":"aU/uJ4Fod+qxOJH794lhCG/w6Gm3qTLdhY6sF2xYKBE=","ReferencedUnityAssetIds":[],"PersistenceVersion":227,"OMVersion":0,"UgcSubVersion":0,"SavedByAccountId":4497,"SavedOnPlatform":0,"SavedOnDeviceClass":0,"Description":"","Tags":[],"ModerationState":0,"CreatedAt":"2026-09-20T00:26:28.115Z"}'
WHERE EXISTS (SELECT 1 FROM subroom WHERE sub_room_id = 5200 AND room_id = 47)
  AND NOT EXISTS (
    SELECT 1 FROM subroom_save
    WHERE sub_room_id = 5200
      AND json_extract(data, '$.DataBlob') = '2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca'
  );

UPDATE subroom
SET current_save_id = (
  SELECT ss.sub_room_data_save_id FROM subroom_save ss
  WHERE ss.sub_room_id = 5200
    AND json_extract(ss.data, '$.DataBlob') = '2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca'
  ORDER BY ss.sub_room_data_save_id DESC LIMIT 1
)
WHERE sub_room_id = 5200 AND room_id = 47
  AND EXISTS (
    SELECT 1 FROM subroom_save
    WHERE sub_room_id = 5200
      AND json_extract(data, '$.DataBlob') = '2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca'
  );

-- Second subroom: the Rec Center itself, next door to the snow market.
INSERT OR IGNORE INTO subroom (sub_room_id, room_id, data)
SELECT 5201, 47, '{"SubRoomId":5201,"RoomId":47,"CreatorAccountId":null,"UnitySceneId":"cbad71af-0831-44d8-b8ef-69edafa841f6","Name":"RecCenter","LastModeratedSaveModerationState":0,"IsSandbox":false,"MaxPlayers":12,"Accessibility":1,"ShouldAutoStageSaves":true}'
WHERE EXISTS (SELECT 1 FROM room WHERE room_id = 47 AND name = 'RecHolidayMarket');

-- Discoverability: winter/holiday/hangout alongside the rro tag.
INSERT OR IGNORE INTO room_tag (room_id, tag, type, is_primary_genre) VALUES (47, 'winter', 0, 0);
INSERT OR IGNORE INTO room_tag (room_id, tag, type, is_primary_genre) VALUES (47, 'holiday', 0, 0);
INSERT OR IGNORE INTO room_tag (room_id, tag, type, is_primary_genre) VALUES (47, 'hangout', 0, 1);
