-- Support a verified creator (influencer partner program): one live support
-- per supporter for 45 days, 7.5% of the supporter's token store spend paid
-- to the creator. Mirrors the lazy DDL in src/creator-support.ts — live DBs
-- do not run migrations on deploy, so the worker creates these on first use.
CREATE TABLE IF NOT EXISTS creator_support (
	supporter_account_id INTEGER PRIMARY KEY,
	creator_account_id INTEGER NOT NULL,
	supported_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS creator_support_audit (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	action TEXT NOT NULL,
	supporter_account_id INTEGER NOT NULL,
	creator_account_id INTEGER,
	expires_at TEXT,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS creator_support_payouts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	purchase_key TEXT NOT NULL UNIQUE,
	supporter_account_id INTEGER NOT NULL,
	creator_account_id INTEGER NOT NULL,
	currency_type INTEGER NOT NULL,
	gross_tokens INTEGER NOT NULL,
	share_tokens INTEGER NOT NULL,
	share_bps INTEGER NOT NULL,
	source TEXT NOT NULL,
	item_ref TEXT,
	created_at TEXT NOT NULL,
	credited_at TEXT
);
