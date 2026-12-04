-- Live Tachyon relay address registered by the cloud relay (see src/tachyon-relay.ts).
-- The worker also creates this lazily, since deploys don't run migrations.
CREATE TABLE IF NOT EXISTS tachyon_relay (
	slot INTEGER PRIMARY KEY CHECK (slot = 1),
	host_port TEXT NOT NULL,
	public_host TEXT NOT NULL DEFAULT '',
	verified TEXT NOT NULL,
	registered_at INTEGER NOT NULL,
	heartbeat_at INTEGER NOT NULL,
	signed_at INTEGER NOT NULL DEFAULT 0
);
