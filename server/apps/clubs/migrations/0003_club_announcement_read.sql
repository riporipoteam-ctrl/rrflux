-- Per-player read state for club announcements so seen announcements stay seen.
CREATE TABLE IF NOT EXISTS club_announcement_read (
  club_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  last_read_announcement_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (club_id, account_id)
);
