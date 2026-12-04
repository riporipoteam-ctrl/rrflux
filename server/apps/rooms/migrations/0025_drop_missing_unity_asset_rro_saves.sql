-- MakeItToMidnight (20930) and Showdown (52815862) saves point at room asset bundles
-- (UnityAssetId 22555d14-... / d03c4c99-...) that no server here can serve. The 2026 client
-- prefetches that bundle, gets 404, and aborts the load with "Error downloading room assets"
-- (FailedToSpawnPlayer 8715) -> sent back to the dorm. Proven by duo CI run 47364951168
-- (Player.log 2026-12-04 15:37/15:38 CET). Every other recovered save has no UnityAssetId and
-- loads, so drop the dangling reference and let the client load the scene + DataBlob.
UPDATE subroom_save
SET data = json_set(data, '$.UnityAssetId', json('null'))
WHERE json_extract(data, '$.UnityAssetId') IN (
	'22555d14-2918-43f3-94d4-da0c893d96c4',
	'd03c4c99-4814-412b-9594-f61851d32225'
);
