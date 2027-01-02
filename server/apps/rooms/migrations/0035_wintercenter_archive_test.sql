-- WinterCenterArchiveTest: PRIVATE archive-restore test room (2027-01-02).
--
-- Restored copy of the SeasonalCenter WinterCenter subroom from the official
-- Rec Room shutdown export (cloned 2026-04-07, archive.org/details/seasonalcenter),
-- seeded for a duo join test only. It is NOT the original public room and NOT
-- RecHolidayMarket (no such room is being claimed or recreated here).
--
-- Private by construction: Accessibility 0 (Private), ExcludeFromLists and
-- ExcludeFromSearch true, IsRRO false, no tags, cloning disallowed. It must not
-- be published or listed until the join test passes and Ripoyt approves.
--
-- The scene blob (991932 bytes, DataBlobHash = base64(sha256(blob))) was uploaded
-- through the storage worker (FileType RoomSave) before this migration and
-- verified byte-identical from the cdn worker at room/2027-01-02/b929c86d-355c-49ba-8a5e-b1ed8227630e.
-- MakerRoom base scene a75f7547-79eb-47c6-8986-6767abcb4f92, PersistenceVersion 248.
-- RoomId 910001 was free on the live API and sits below the live clone-allocation
-- range, so future clones (MAX(room_id)+1) cannot collide with it.
-- Roles: Coach (1) creator; Ripo6000 (121) and the duo testers (21/24) co-owners.
-- Idempotent: every insert is guarded, so a re-run changes nothing.

INSERT OR IGNORE INTO room (data, visits) SELECT '{"RoomId":910001,"Name":"WinterCenterArchiveTest","Description":"PRIVATE TEST - restored archive copy of the SeasonalCenter WinterCenter subroom (official Rec Room export, cloned 2026-04-07, archive.org/details/seasonalcenter). Not the original public room and not RecHolidayMarket. Do not publish until the duo join test passes and Ripoyt approves.","ImageName":"DefaultRoomImage.jpg","WarningMask":0,"CustomWarning":null,"CreatorAccountId":1,"State":0,"Accessibility":0,"PublishState":0,"SupportsLevelVoting":false,"IsRRO":false,"IsRecRoomApproved":false,"ExcludeFromLists":true,"ExcludeFromSearch":true,"SupportsScreens":true,"SupportsWalkVR":true,"SupportsTeleportVR":true,"SupportsVRLow":true,"SupportsQuest2":true,"SupportsMobile":true,"SupportsJuniors":true,"MinLevel":0,"AgeRating":2,"CreatedAt":"2027-01-02T12:30:00.000Z","PublishedAt":"2027-01-02T12:30:00.000Z","BecameRRStudioRoomAt":null,"Stats":{"CheerCount":0,"FavoriteCount":0,"VisitorCount":0,"VisitCount":0},"RankingContext":null,"IsDorm":false,"IsPlacePlay":false,"MaxPlayerCalculationMode":0,"MaxPlayers":12,"CloningAllowed":false,"DisableMicAutoMute":false,"DisableRoomComments":false,"EncryptVoiceChat":false,"ToxmodEnabled":true,"LoadScreenLocked":false,"UgcVersion":1,"PersistenceVersion":248,"UgcSubVersion":248,"MinUgcSubVersion":248,"AutoLocalizeRoom":false,"LocalizationContext":{"TargetLocale":null,"Scope":null,"LocalizedFields":["Description","CustomWarning"]},"IsDeveloperOwned":true,"RankedEntityId":"910001","Roles":[{"AccountId":1,"Role":255,"LastChangedByAccountId":null,"InvitedRole":0},{"AccountId":121,"Role":30,"LastChangedByAccountId":null,"InvitedRole":0},{"AccountId":21,"Role":30,"LastChangedByAccountId":null,"InvitedRole":0},{"AccountId":24,"Role":30,"LastChangedByAccountId":null,"InvitedRole":0}],"IsJuniorCreated":false,"PromoImages":[],"PromoExternalContent":[],"LoadScreens":[],"RestrictedCircuitsAllowListNames":[]}', 0
WHERE NOT EXISTS (SELECT 1 FROM room WHERE room_id = 910001)
  AND NOT EXISTS (SELECT 1 FROM room WHERE json_extract(data, '$.Name') = 'WinterCenterArchiveTest');

INSERT INTO subroom (room_id, data) SELECT r.room_id, '{"CreatorAccountId":1,"UnitySceneId":"a75f7547-79eb-47c6-8986-6767abcb4f92","Name":"WinterCenter","LastModeratedSaveModerationState":0,"IsSandbox":true,"MaxPlayers":12,"Accessibility":2,"ShouldAutoStageSaves":true,"DataSavedAt":"2027-01-02T12:30:00.000Z","RoomDataBlob":"2027-01-02/b929c86d-355c-49ba-8a5e-b1ed8227630e","PersistenceVersion":248,"InventionUsage":"CAESBwiY3ZcBEAYSBwi29pkBEAESBgimqH4QAQ=="}'
FROM room r WHERE json_extract(r.data, '$.Name') = 'WinterCenterArchiveTest'
  AND NOT EXISTS (SELECT 1 FROM subroom s WHERE s.room_id = r.room_id);

INSERT INTO subroom_save (sub_room_id, data) SELECT s.sub_room_id, '{"UnitySubAssets":[],"ReferencedUnityAssets":[],"DataBlob":"2027-01-02/b929c86d-355c-49ba-8a5e-b1ed8227630e","DataBlobHash":"INGfv9FguI+N+MtDH2nAXEYbLfIuOy2qqxHNwpAQ4Ak=","ReferencedUnityAssetIds":[],"PersistenceVersion":248,"OMVersion":0,"UgcSubVersion":248,"SavedByAccountId":1,"SavedOnPlatform":0,"SavedOnDeviceClass":0,"Description":"Restored archive WinterCenter (SeasonalCenter clone export 2026-04-07)","Tags":[],"ModerationState":0,"CreatedAt":"2027-01-02T12:30:00.000Z","UnityAssetId":"a9e8247e-8b99-45cd-940f-063b139ee159"}'
FROM subroom s JOIN room r ON r.room_id = s.room_id
WHERE json_extract(r.data, '$.Name') = 'WinterCenterArchiveTest'
  AND NOT EXISTS (SELECT 1 FROM subroom_save ss WHERE ss.sub_room_id = s.sub_room_id
    AND json_extract(ss.data, '$.DataBlob') = '2027-01-02/b929c86d-355c-49ba-8a5e-b1ed8227630e');

UPDATE subroom SET current_save_id = (
  SELECT ss.sub_room_data_save_id FROM subroom_save ss
  WHERE ss.sub_room_id = subroom.sub_room_id
    AND json_extract(ss.data, '$.DataBlob') = '2027-01-02/b929c86d-355c-49ba-8a5e-b1ed8227630e'
  ORDER BY ss.sub_room_data_save_id DESC LIMIT 1)
WHERE room_id = (SELECT room_id FROM room WHERE json_extract(data, '$.Name') = 'WinterCenterArchiveTest' LIMIT 1)
  AND current_save_id IS NULL;
