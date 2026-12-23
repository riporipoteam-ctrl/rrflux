# Lane C — D1/KV/DO → CMO SQLite/Postgres data sync & migration

Status: integrated into `vm-server/` on branch `feat/vm-server-data-sync`
(off `vm-server-operation`): `sync.mjs`, `password-compat.mjs`,
`sync.test.mjs`, this plan; `server.mjs` login dual-verifies + rehashes.
NOT run against prod, nothing deployed, no secrets used, no CF creds in
shell. Run: `node sync.mjs …` (see §3), tests: `npm test`.

## 1. What exists today (inspected 2026-12-23)

**Source — Cloudflare, shared `recflare` D1** (one DB, many workers, each
with its own `migrations_table`): `account` is a JSON blob (`data` +
generated `account_id`/`username_lower`/`has_plus`, `avatar` column);
`rooms` is likewise a JSON blob (`RoomId`/`Name`/`CreatorAccountId`
generated); plus `platform_account`, `refresh_tokens`, `flux_link_codes`,
`flux_social_links/privacy`, `flux_photo_visibility`, `interaction`
(cheer/favorite/last-visit), `message_thread`/`thread_member`/`message`
(contents = opaque envelope `{"Type":0,"Version":1,"Data":"…"}`),
`item_wishlist`, `announcement`, and every other worker's tables
(econ balances/inventory/avatar/clubs/lists/… — see §6 NO-GO scope).
**KV** `RECFLARE_PLAYER_SETTINGS`: key `player:<id>` → JSON settings map
(also holds chat-privacy toggles). Eventually consistent.
**DO** `NotificationsHub` (notify worker, sqlite class): live SignalR-style
connections. No player-record tables found in its bindings; durable rows
it writes go to D1 `notification`/`audit_log`. Treat DO state as ephemeral
connections unless a storage inventory proves otherwise — clients
reconnect, nothing to migrate, but verify before cutover (§5 step 0).

**Target — vm-server** (Node ≥22.5, `node:sqlite`, zero deps): `accounts,
sessions, rooms, room_favorites, chat_threads/members/messages,
item_wishlist, store_items, announcement, presence, commands`.
It is a *lossy projection*: no account blob (Plus/birthday/roles/bio/
platform), no room blob (SubRooms/tags/roles), no cheer/last-visit, no
chat read-state/snooze, no player settings. Importing only into those
tables would silently reset that data. This tool therefore also writes
additive preservation tables (`account_blob, room_blob, platform_account,
interaction, chat_member_state, chat_message_raw, flux_social_*,
player_settings, sync_meta`) in the same DB. vm-server's
`CREATE TABLE IF NOT EXISTS` leaves them untouched; routes can adopt them
incrementally. **CMO**: Free plan, Postgres 0.5GB with daily backups,
SQLite only if local disk survives redeploy (unproven). Tool supports
both: direct SQLite import, or `export-postgres` idempotent upsert SQL.
Postgres needs a server port of vm-server queries — that is separate work;
SQLite-on-persistent-disk is the lower-risk first cutover if proven.

**Password hashes are incompatible — the no-reset crux.** Worker:
PBKDF2-SHA256 100k, `saltB64:hashB64` in the account blob. VM: scrypt,
`saltHex:hashHex`. Copying verbatim = every credential login breaks.
Fix implemented in `password-compat.mjs`: imported hashes stored as
`pbkdf2-sha256$100000$salt$hash`; login dual-verifies and rehashes to
scrypt on first success; re-sync never downgrades a rehashed row.
Platform-only accounts (no `passwordHash`, often no email) get
`!locked-no-password` + `email=''` (VM columns are NOT NULL) and keep
logging in via `platform_account`, which is migrated. **Patch applied** on this branch: vm-server `checkPass`/`login` use
`verifyPassword` + rehash-on-first-good-login (`server.mjs`, proven by
the login-proof test in `sync.test.mjs` against a synthetic fixture).

## 2. Mapping (all IDs preserved verbatim)

| Source | Target | Notes |
|---|---|---|
| `account` blob | `accounts` + `account_blob` | username/display/email/created; full blob kept |
| `platform_account` | same | cached/platform login survives |
| `flux_social_links` | same | hashed website session survives (no relink) |
| `flux_social_privacy`, `flux_photo_visibility` | same | prod table may lack newer cols → defaults filled |
| `rooms` blob | `rooms` + `room_blob` | visits from `Stats.VisitCount` |
| `interaction` | same + `room_favorites` derived | cheer/last-visit preserved |
| `message_thread/member/message` | `chat_threads/members/messages` + `chat_member_state` + `chat_message_raw` | body = envelope `Data`; raw envelope + moderation kept; `created_by` = lowest member id (source has none) |
| `item_wishlist`, `announcement`, `store_items` | same shape | announcement surrogate `id` kept |
| `image` blob (photos metadata) | `image` (id/name/player/room + full blob) | SavedImage metadata only; photo BYTES are in R2/object storage, not D1 — separate copy, not this tool |
| `image_interaction` | same | photo cheers |
| `catalog` (D1 store table) | `catalog` verbatim | econ catalogue; carries no token price, so no `store_items` rows are invented — vm shop still reads seed-shaped `store_items` until a route reads `catalog` |
| KV `player:<id>` | `player_settings` | non-player keys reported, not guessed |
| `refresh_tokens`, `flux_link_codes`, sessions, presence, commands | **never exported** | single-use/rotated/ephemeral; players re-login once, credentials unchanged — not a reset |

## 3. Tool usage

```sh
# 0. Offline D1 snapshot (operator creds; never in this repo):
wrangler d1 export recflare --remote --output d1.sql
sqlite3 d1-export.db < d1.sql            # or use a D1 Time Travel restore copy
wrangler kv key list  --namespace-id <id>          # then bulk-get values -> kv.json
#    kv.json accepted shapes: {"player:7":"{...}"} | [{key,value}] | {keys:[...]}

node sync.mjs export --from-sqlite d1-export.db --kv kv.json --out bundle.json   # 0600, sensitive
node sync.mjs inspect --bundle bundle.json          # counts only, no values
node sync.mjs import --bundle bundle.json --to-sqlite flux-vm.db --dry-run
node sync.mjs import --bundle bundle.json --to-sqlite flux-vm.db
node sync.mjs verify --bundle bundle.json --to-sqlite flux-vm.db   # counts/hashes/orphans
node sync.mjs export-postgres --bundle bundle.json --out import.sql # CMO Postgres path
```

Idempotent sync = re-export + re-import: unchanged rows report
`unchanged`, changed rows `updated`, new rows `inserted` (full-snapshot
hash-diff; source tables mostly lack `updated_at`, so cursor deltas would
miss edits). Deletions are invisible to snapshots: `--prune` exists but is
off by default, never touches accounts/blobs/platform links, and must
only run against a *complete* export after cutover — a partial export
with `--prune` would delete real rooms/chat. Username collision
(same name, different id, in bundle or vs target) aborts the whole
transaction. Bundle checksums (per-table SHA-256 manifest) reject
tampered/truncated exports. Explicit-id inserts advance SQLite
AUTOINCREMENT sequences, so new signups/rooms/messages cannot collide.

## 4. Dual-write / read-fallback risks (why not to)

**Recommendation: no dual-write, no write fallback. Single writer at a
time, short write-freeze cutover (§5).** Specific failure modes here:

- **Toggle endpoints are not idempotent** (room favorite toggles; cheer
  likewise). Retry/fallback to the second store double-toggles = silently
  wrong state. Wishlist add/remove and settings PUT *are* idempotent.
- **Auth split-brain:** signup on CMO, fallback login reads CF → account
  "doesn't exist"; password change on one side, old hash on the other;
  refresh-token rotation is single-use — dual redeem kills sessions.
- **ID allocation:** both sides AUTOINCREMENT/`MAX(id)+1` (worker
  `createAccount`) → same id, different players. Unmergeable.
- **Chat:** post succeeds on A, timeout, retry on B → duplicate messages
  with different ids; read-state diverges; WS fan-out only reaches
  sockets on one side.
- **Read fallback serves stale data as truth:** D1 already has read-replica
  flap (announcements code reads primary for this reason); KV is
  eventually consistent. Fallback reads after a CMO write resurrect
  deleted favorites/rooms and undo privacy toggles (photo visibility
  falling back to "public" is a privacy incident, not a glitch).
- **Econ:** balances/purchases must never dual-write (double-spend).
  Econ stays on CF in this migration regardless (§6).
- If dual-write is ever mandated: transactional outbox on the writer +
  idempotency keys + per-entity version, CF as replica only, never
  client-side fallback writes. That is a project, not a config flag.
- Safe fallback that *is* allowed: idempotent GETs (rooms list, shop,
  announcements, stats) may fall back CF↔CMO with short cache; writes
  fail closed with a retryable error instead of landing on the other DB.

## 5. Cutover runbook

0. **Inventory & backup:** list all D1 tables + row counts; KV key count
   and non-`player:` keys; confirm NotificationsHub DO storage contents;
   D1 Time Travel bookmark + export kept off-box; CMO disk-persistence
   test (signup → redeploy → login) or commit to Postgres.
1. **Shadow:** export → import to CMO SQLite/Postgres → `verify` clean →
   run vm-server tests + load test against CMO URL → real test account
   (credential login incl. PBKDF2→scrypt rehash, platform login, rooms,
   favorites, chat history, wishlist, settings, website session).
   Repeat export/import on a schedule; watch `updated` counts sane.
2. **Freeze:** maintenance flag stops writes on migrated surfaces on CF
   (reads stay up). Announce in-game. Target minutes, not hours.
3. **Final sync:** fresh export → import → `verify` (0 missing, hash
   match, orphans explained) → spot-check owner account + counts vs CF.
4. **Flip:** client/launcher config points migrated surfaces at CMO;
   CF becomes read-only for them. No forced game re-download.
5. **Rollback window (decide duration in advance):** config flip back to
   CF is clean only if CMO took no writes. Once CMO writes exist,
   rollback requires reverse export (CMO → bundle → CF transform, not
   built) or accepting loss of the window's writes. State the rule
   before flipping; keep CF data untouched during the window.
6. **Decommission** CF surfaces only after window + a verified CMO backup
   restore drill (SQLite `VACUUM INTO` copy / Postgres backup restore).

## 6. Scope / NO-GO

This migrates only the vm-server parity surface. Econ (balances,
inventory, avatar, outfits, progression, challenges), clubs, lists,
relationships, images/photos bytes, moderation, match/rooms instances,
subroom saves etc. remain on CF and keep burning Workers quota until
ported. **Pointing the whole client at CMO as sole backend before those
port = player reset for everything unported. NO-GO.** Cut over per
surface. Also unproven until tested on CMO: Node version (≥22.5 for
`node:sqlite`), WS through proxy, RAM cap, disk persistence, traffic cap.

## 7. Tests

`node --test sync.test.mjs` — 7/7 (plus vm-server `test.mjs` via `npm test`): id/blob/password preservation + idempotent
re-import; rehash survives re-sync; username conflict aborts atomically;
tampered bundle rejected + delta update; prune off-by-default and never
accounts; Postgres upserts/escaping/downgrade-guard; PBKDF2 account
logs into the real `server.mjs` over HTTP, rehashes to scrypt, wrong
password 401, re-sync does not downgrade. Fixture also covers photos
metadata (`image`/`image_interaction`/`flux_photo_visibility`), store
(`catalog` + `store_items`) and chat counts. Fixture is a
D1-shaped SQLite DB (generated columns, envelope chat, platform-only
account, refresh token that must not export). No prod data, no secrets.

## Integration notes (lane A)

- Landed in a clean worktree/branch off `vm-server-operation`; the dirty
  `rrflux-vm-server` tree (uncommitted Azure DB-path/journal/health mods)
  was not touched and is NOT in this branch — merge/rebase must reconcile
  those before this reaches the live Azure deploy, or the deploy loses
  them. `Dockerfile` now copies `password-compat.mjs` + `sync.mjs`
  (server.mjs imports the former; a server-only copy would crash).
- Still NOT prod-run: needs an operator D1 export (wrangler, §3 step 0)
  and the §5 shadow/cutover runbook. No CF credentials were available
  in the integration shell, so export against real D1 is unverified;
  only the synthetic D1-shaped fixture is proven.
- Open follow-ups: photo bytes (R2) copy; vm shop/catalog route reading
  `catalog`; preservation tables (`account_blob`, `image`, …) adopted by
  routes incrementally; econ/clubs/etc. remain CF (§6 NO-GO unchanged).
