-- Operator store discount (Flux social admin → Store discounts).
-- Single current config (id = 1) written by the api worker's admin endpoints
-- and read by econ's applyPricePolicy, plus an append-only audit trail.
-- Mirrors the lazy DDL in src/store-discount.ts — keep in sync.
CREATE TABLE IF NOT EXISTS store_discount (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  percent INTEGER NOT NULL,
  scope TEXT NOT NULL,
  category TEXT,
  item_ids TEXT NOT NULL DEFAULT '[]',
  starts_at TEXT,
  ends_at TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS store_discount_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  percent INTEGER NOT NULL,
  scope TEXT NOT NULL,
  category TEXT,
  item_ids TEXT NOT NULL DEFAULT '[]',
  starts_at TEXT,
  ends_at TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
