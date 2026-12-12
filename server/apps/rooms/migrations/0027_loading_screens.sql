-- Published loading screens (operator promos shown while switching rooms).
-- Multiple entries rotate: rooms worker serves every active screen in the
-- room's LoadScreens array. Code also creates this lazily (ensureTable).
CREATE TABLE IF NOT EXISTS loading_screens (
	id TEXT PRIMARY KEY,
	data TEXT NOT NULL,
	created_at TEXT NOT NULL
);
