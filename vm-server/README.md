# Flux VM server (Bob VM) — operation 2026-12-23

Why: Cloudflare Workers free 100k/day exceeded; quota died overnight
(~500 req/min 01:00-04:04), not from 2 players. Main-branch plugin
already polls client-commands every 30s (5s owner-active, backoff to
300s on failure) — overnight burner still needs CF analytics by path.

## What runs here
Zero-dependency Node 24 + node:sqlite (WAL). Hot paths only:
`/health`, `/fluxsocial/stats`, `POST /player/heartbeat` (in-memory
presence, DB flush coalesced 5s, nextHeartbeatSec=60),
`GET /api/bootstrap` (1 bundled call vs 40-80),
`GET /api/client-commands/poll` (25s long-poll),
`POST /api/client-commands` (wakes long-poll).

Run: `PORT=8787 node server.mjs` · Load: `node load-test.mjs`
Proof 2026-12-23: 500 simulated players, 0 errors, 785-826 rps via
fetch client (1727 rps keep-alive), RSS ~108MB, online=500.
Simulated API load only — NOT 500 real game clients, voice/movement
is Tachyon relay, separate.

## Exposure
Tailscale installed but NOT connected on VM (`tailscale status`:
Not connected). Needs Ripoyt Tailscale login, then:
`tailscale funnel 8787` → stable *.ts.net HTTPS, websockets ok.
Until then server is localhost-only; do not claim public.

## Fallback / safety
Cloudflare stays DB-of-record + fallback. Client/launcher config
must point hot paths at VM only after Funnel URL verified, with
automatic fallback to CF on 5xx/timeout. No forced game re-download:
config/plugin update via launcher only.
Backups: `backup.sh` copies SQLite WAL db timestamped; keep off-box
copy in repo-hidden storage. Watchdog: `watchdog.sh` restarts server
if /health fails (cron 1min).

## Burn cuts still owed (yuBot/Bob)
1. CF dashboard analytics 01:00-04:04 top Worker/path (names burner).
2. Heartbeat 60s + jitter; bootstrap bundle in real client.
3. Images: atlas/R2+zone cache, immutable Cache-Control, 256px thumbs.
4. Website stats poll >=60s; pause overnight probes.
5. Chat fan-out batch patch verify deployed.
Target math at 60s heartbeat + long-poll: ~65 req/player-hr vs
225-330 today; VM meter is bandwidth/RAM, not requests.
500 concurrent = load-test target, not a guarantee until real-client
test through Funnel.

## Parity extension 2026-12-23 (Lane 3)
Mirrored from `server/apps` worker code, same route/DTO shapes, VM-local
SQLite: auth (`/fluxsocial/signup|login|logout|me`, `/account/me`,
`/connect/token`, scrypt + hashed session tokens), rooms (`/rooms` CRUD
read/create, `/fluxsocial/rooms`, favorites, featured), chat (REST
`/thread*` + WebSocket `/chat/ws?token=`, zero-dep RFC6455), presence
(`/api/presence/online`, stats now includes `accounts`), store read
(`/fluxsocial/shop`, `/api/catalog/v1/all`), wishlist
(`/api/itemWishlists/v1/*`, same dedupe-key fields as econ worker),
announcements (`/api/announcement/v1/get` worker DTO + admin
create/list/delete behind `ADMIN_TOKEN`; unset = admin disabled).
Optional `seed.json` (see `seed.example.json`) loads catalogue/
announcements/rooms when tables are empty. Bootstrap now bundles
account + announcements + featured rooms (5s read cache on hot paths).
Tests: `node --test test.mjs` — 7/7 pass (auth, rooms, chat REST+WS,
store/wishlist, announcements, long-poll). Live localhost:8787 restarted
on new code; 500-player load 0 errors, online=500 (287-601 rps across
runs under shared-VM load avg ~5.8; earlier quiet run 785-826 rps).
Cloudflare remains DB-of-record: VM-local accounts/rooms/chat do NOT
sync with prod until a data migration is built and proven.
Public route: see `PUBLIC-ROUTE.md` (Altare first, CMO Studio test,
Railway trial; deploy configs `Dockerfile`/`railway.toml`/`start.sh`).
Tailscale Funnel remains dead (client-only); no public URL yet.

## Deploy-blocker fixes 2026-12-23 (Lane 4)
1. `package.json` added (engines node>=22.5, `npm start`/`npm test`) for
   Altare/CMO runtime detection. Zero dependencies, no lockfile needed.
2. Relative `DB_PATH=./data/flux-vm.db` no longer crashes when `data/` is
   missing — server creates `path.dirname(path.resolve(DB_PATH))`.
3. Auth throttle (30/min/IP) keys on first `X-Forwarded-For` hop when
   `TRUST_PROXY=1` (set by `start.sh`/`Dockerfile`; set it in console for
   package.json deploys behind a proxy, leave unset if directly exposed).
   Was: shared proxy IP = one global bucket for all signups/logins.
4. `backup.sh` rewritten WAL-safe: `VACUUM INTO` + integrity_check, honors
   `DB_PATH`/`BACKUP_DIR`/`KEEP` (14), fails loud if DB missing. Was:
   plain `cp` of `.db` only, losing WAL contents.
5. `roomDTO` N+1 fixed: list endpoints run one grouped favorite-count
   query (`roomsDTO`); single-room GET builds DTO once.
6. Presence evicts after 90s (`PRESENCE_TTL_MS` override) and the 5s flush
   writes dirty rows only. Was: map never evicted, all rows rewritten/5s.
7. WS chat fan-out via member->socket index: one members query + one
   prebuilt frame per message, delivered only to members' sockets. Was:
   `isMember` DB query per connected socket (~490/msg at 500 sockets).
Also: `watchdog.sh` honors `PORT`; a credential that had been left in a
`start.sh` comment was removed from the tree (rotate it — git history
still contains it).
Proof 2026-12-23 (isolated port/DB, shared VM): tests 7/7 (incl. new
regressions for relative DB_PATH, per-XFF throttle, favorite count,
presence eviction, WAL backup); 500-player HTTP load 0 errors, 622 rps,
online=500; `/rooms` 100 rooms x100 concurrent 388ms wall; WS 500/500
connected, 1,000 msgs into 50x10-member threads = 10,000/10,000 frames
in 520ms (was ~2,500 in 3s), 10 msgs into a 500-member thread =
5,000/5,000 frames in 137ms; RSS ~115MB.

## Data sync from Cloudflare D1/KV (lane A, not prod-run)
`sync.mjs` (export/import/verify/export-postgres/inspect) migrates the
vm-server parity surface from a D1 export + KV dump into this SQLite DB:
accounts (+full blob, PBKDF2 hashes wrapped for dual-verify), rooms,
chat, wishlist, announcements, photos metadata (`image`/
`image_interaction`/`flux_photo_visibility`), store (`catalog` +
`store_items`), player settings. Login dual-verifies imported PBKDF2
hashes and rehashes to scrypt on first success — no password reset.
Full mapping, risks and cutover runbook: `SYNC-PLAN.md`. Tests:
`npm test` (server parity + `sync.test.mjs`, incl. synthetic-fixture
login proof). Not run against prod; Cloudflare remains DB-of-record
until the shadow/cutover steps in the plan are done.

## Replication (outbox)

Durable writes enqueue transactional-outbox events (`replication.mjs`); `/replication/*` endpoints are relay-only and need `REPL_TOKEN` set (unset = disabled). Econ/balance, credentials, sessions and presence never replicate. Design + Cloudflare-side spec: [CF-REPLICATION.md](CF-REPLICATION.md). Tests: `npm test` (server parity + `sync.test.mjs` + `replication.test.mjs`).

## Parity Lane C 2026-12-23 (branch feat/vm-parity-lane-c)
Photos metadata CRUD+visibility (bytes stay CF/R2, multipart → 415),
Watch `/api/videos*` catalog, matchmaking room-instance join stub
(CF envelopes/error codes; relay not on VM, 503), storefront catalog
reads + balance/purchase fail-closed to CF (`CF_ECON_BASE` proxy or
503, VM never spends), CF HS256 JWT compat (`JWT_SECRET` env;
`/connect/token` mints CF-shaped JWTs), heartbeat/client-commands
auth-gated. Full route list + still-missing: `PARITY.md`.
Tests 12/12. Load test mints CF JWTs when `JWT_SECRET` is set.
