-- Feed ranking aggregates interaction by room_id (getRoomStats/attachStats);
-- the PK is (player_id, room_id), so every hot/recommended/trending/similar
-- open full-scanned interaction. Covering index for the grouped sums.
CREATE INDEX IF NOT EXISTS idx_interaction_room ON interaction (room_id, cheered, favorited);
