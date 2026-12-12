-- Per-photo visibility for Flux Social in-game photos (owned by the `auth`
-- worker; consumed by `accounts`).
-- Kept in sync with FLUXSOCIAL_SCHEMA_DDL in apps/accounts/src/fluxsocial-db.ts.
--
-- An in-game photo (ShareCamera) is owner-only ('private') until the player
-- posts it to the Flux feed or marks it public. Only explicitly-set rows are
-- stored — no row means 'private'. Keyed by the image table's `id` (the
-- photo's Id); `account_id` is recorded so a visibility update can be
-- ownership-checked in one lookup.

CREATE TABLE IF NOT EXISTS flux_photo_visibility (
  image_id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flux_photo_visibility_account ON flux_photo_visibility (account_id);
