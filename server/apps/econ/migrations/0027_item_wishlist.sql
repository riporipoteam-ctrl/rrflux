-- Item wishlists: one row per (account, item). payload is the client's posted
-- field set as JSON, served back verbatim; item_key is the dedupe key.
CREATE TABLE IF NOT EXISTS item_wishlist (
	account_id INTEGER NOT NULL,
	item_key TEXT NOT NULL,
	payload TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (account_id, item_key)
);
