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
