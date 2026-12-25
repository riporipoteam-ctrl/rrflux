-- Takeover lane A (2026-12-25): player_subscription (migration 0028)
-- never replicated, and vm-server had no /subscription/* routes at all
-- (CMO GET /subscription/subscriberCount/23 = 404, CF = 0). The api
-- worker now replicates 'subscription' set-state events: triggers are
-- installed lazily by ensureReplicationTables (replication-db.ts
-- buildEnqueueTriggers) on the next authenticated /replication/* call;
-- drop any stale copies first so reinstall is clean. Backfill is
-- operator-run: POST /replication/backfill {"force":true} after deploy.
DROP TRIGGER IF EXISTS repl_enqueue_subscription_insert;
DROP TRIGGER IF EXISTS repl_enqueue_subscription_delete;
