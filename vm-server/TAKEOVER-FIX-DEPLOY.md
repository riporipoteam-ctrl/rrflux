# CMO takeover fix — deploy notes (2026-12-25, lane A)

## What was broken (live evidence)
- `GET /subscription/subscriberCount/23` on CMO = 404 (CF = 0): vm-server
  never implemented ANY `/subscription/*` route, `player_subscription`
  table, or subscription replication. Not a routing typo — whole surface
  missing (clubs worker owns it on CF).
- `outboundProven:false, outboxDelivered:0, outboxPending:0` at 42m uptime
  with relay heartbeat succeeding every pass: relay `maybeProbe` latched
  `probeAttempted=true` BEFORE its first attempt, once per process. First
  pass races VM startup / runs before any cf-origin account is adopted
  (seeded rows are `vm:<id>`, probe 409s) / sees pending>0 — any of those
  burned the only attempt; a long-lived relay never probed again.
- `jwtParityConfigured:false` = `JWT_SECRET` env var is NOT set on CMO.
  Code cannot fix this. Until set (same shared secret as CF workers,
  packages/jwt, via CMO host secret store — never in repo/chat/zip):
  CF-minted JWTs are REJECTED on CMO, and CMO `/connect/token` mints
  opaque VM sessions CF will not accept. Takeover auth parity is blocked
  on this one env var. Verify: `/health` takeover.jwtParityConfigured=true.

## Fixes in this zip (vm-server)
1. Relay probe retries every pass until enqueued/proven (pending>0 guard =
   max one probe in flight; status/probe are VM-local, no CF burn; once
   enqueued, never re-enqueues in that process).
2. Subscription surface mirroring CF clubs worker: bare-int
   `GET /subscription/subscriberCount/:id`, `details/:id`, `details/:name`
   ({}), `mine/member`, `my/subscriptions|subscribers`,
   `top/creators[/count]`, `:id/subscribers|subscriptions`,
   POST/PUT subscribe + DELETE/POST unsubscribe (+ CF aliases),
   `GET /club/:id` subscription-club DTO (ClubType 1, Creator=100).
   `player_subscription` table (CF migration 0028 shape); writes enqueue
   `subscription` set-state events in the same transaction.
3. Replication: `subscription` entity apply (deferred until both accounts
   exist), backfill snapshot includes subscriptions, probe skips system
   ids (id>1), unknown entities DEFER instead of reject (rejected is
   acked by relay = lost during rolling deploy; econ/balance/wallet/
   session/presence still terminally rejected).
4. Dockerfile now copies `replication-relay.mjs`+`start.sh` and runs
   start.sh (relay was missing from the image; Docker deploy could never
   prove outbound).
5. `/health` takeover gains `playerSubscriptions` count.

## CF side (in worktree, NOT in this zip — must deploy api worker)
`server/apps/api/src/replication-db.ts` + migration 0034: `subscription`
entity, replicated_subscriptions + player_subscription tables,
insert/delete enqueue triggers (applying-flag echo suppression), apply
projects cf:<id> pairs into serving `player_subscription`, backfill job,
unknown-entity defer. Order is safe either way now (deferred, not
ack-dropped), but subscription events only LAND once both sides deploy.

## Deploy sequence (parent/operator)
1. Set `JWT_SECRET` on CMO (host secret store, same value as CF workers).
2. Deploy this zip to CMO (restart server AND relay — start.sh spawns both;
   an old relay process keeps the burned probe latch).
3. Deploy CF api worker (worktree changes) + migration 0034 if migrations
   are operator-run (triggers also install lazily on next relay poll).
4. Force backfill once so existing CF subscriptions reach CMO:
   `POST CF /replication/backfill {"force":true}` with REPL_TOKEN.
   Until this lands, CMO subscriber counts read 0 — do not cut profile
   traffic over on counts alone before step 4 verifies.
5. Verify (exact):
   - `GET https://vm-server.madebycmo.com/subscription/subscriberCount/23`
     -> 200 bare integer, equals CF value.
   - `GET /health` -> takeover.jwtParityConfigured=true,
     playerSubscriptions present, replication.outboundProven=true,
     outboxDelivered>=1, outboxPending=0, healthy=true (within one relay
     interval ~60s of restart; probe enqueues on first pass now that
     cf-origin accounts exist).
   - Subscribe/unsubscribe on CMO route, confirm count moves and CF
     count follows after one relay pass (and vice versa).

## Tests
- vm-server: `npm test` 55/55 (new: subscription routes+replication+
  unknown-entity defer; probe retry after 409).
- CF: trigger SQL verified against local SQLite (insert/delete enqueue,
  self/system excluded, applying suppresses echo). Vitest suite NOT run
  locally (no pnpm/node_modules in worktree) — CI/duo must run
  `server/apps/api` replication tests incl. new subscription test.
