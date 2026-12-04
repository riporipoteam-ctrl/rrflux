-- User request 2026-12-04: take MakeItToMidnight, Showdown and MyLittleMonsters out of
-- Rec Room Originals / Play (they can't load on this server). Rows are kept; only hidden.
UPDATE room
SET data = json_set(data, '$.ExcludeFromLists', json('true'), '$.ExcludeFromSearch', json('true'))
WHERE room_id IN (20930, 52815862, 52815871);

DELETE FROM room_tag WHERE room_id IN (20930, 52815862, 52815871) AND tag = 'rro';
