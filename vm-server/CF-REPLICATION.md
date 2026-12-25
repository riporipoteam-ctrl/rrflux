# Outbox replication: VM ⇄ Cloudflare — design + Worker endpoint spec

Status: **VM side implemented and tested** (`replication.mjs`,
`replication.test.mjs`, wired into `server.mjs`). **CF endpoints
implemented and tested** in the `api` worker
(`server/apps/api/src/replication-db.ts`, `src/routes/replication.ts`,
`src/test/replication.test.ts`, migration `0031_replication.sql`):
apply/outbox/ack/status behind `REPL_TOKEN`, same statuses and rules.
Announcement events land in the real `announcement` table; every other
entity lands in `replicated_*` shadow tables keyed by replication id
(accounts/rooms/chat tables are JSON-blob stores owned by other workers —
see the header of `replication-db.ts` for the mapping and the
`cf_account_id` profile-shadow link).
**CF write enqueue implemented**: D1 triggers (`repl_enqueue_*`, migration
`0032_replication_enqueue_triggers.sql`, also installed lazily by the api
worker for source tables that exist) enqueue local writes to
accounts/rooms/interaction/message_thread/thread_member/message/
item_wishlist/announcement in the same transaction, firing only when a
replicated field changes (visit/XP/stat blob churn enqueues nothing;
system rows — accounts 0/1, dorm room 1 — never replicate). Inbound apply
sets `replication_state.applying=1` inside its commit batch so real-table
writes (announcement) never echo. Triggers install only once a
`/replication/*` endpoint is called with `REPL_TOKEN` set, so nothing
enqueues while replication is disabled.
**Backfill implemented both sides**: VM `REPL_BACKFILL=1` at startup; CF
`POST /replication/backfill` (token-gated, one-time `backfill_done`
guard, `{force:true}` re-emits) snapshots accounts → rooms → threads →
messages → favorites → wishlist → announcements → KV settings in
dependency order, skipping rows whose last writer was the peer.
**Relay implemented**: `vm-server/replication-relay.mjs` (+ tests) syncs
both directions, acks only settled statuses, retries deferred/conflict,
dead-letters after `REPL_RELAY_MAX_ATTEMPTS` without acking/dropping.
**Lane D zero-loss fix (2026-12-25)**: root cause of CMO missing room
47 + every post-seed account found — enqueue triggers/backfill/
existence checks referenced tables `accounts`/`rooms`, but prod
renamed them to `account`/`room` (auth/rooms migration 0005), so
account+room writes never enqueued and backfill silently skipped
both. Fixed to singular names everywhere (+ migration 0033 drops
stale triggers for lazy reinstall), room payloads now carry
sceneLocation/dataBlob(maxCapacity/subRooms from `subroom` (blob
KEYS, never bytes) with subroom triggers re-emitting the parent
room, VM apply preserves the peer numeric id when free (room 47
stays 47) and lands scene+subrooms, live settings enqueue from
playersettings (D1 binding, awaited, 503 on enqueue failure) and
from the VM `/playersettings` route (was missing entirely), health
now requires `outboundProven` (relay auto-probes one harmless
`__repl_probe` settings event), sentinel-hash logins verify once
against CF auth (`CF_AUTH_BASE`) and plant a local scrypt hash,
econ purchases attempted during a CF outage queue an intent row
(never auto-replayed: buyItem has no idempotency key), and the
plugin rewrites FUTURE requests to CMO after 3 consecutive CF
5xx/no-response mid-session (never replays the failed request).
**Remaining gaps**: photo bytes/friend graph/bans/notify hub/club+
event matchmake still CF-only; SignalR push stays CF mid-session;
sentinel accounts that never log in while CF is up still cannot log
in during a CF outage (encrypted credential channel below is the
designed closure, not yet built); CMO env must set `CF_ECON_BASE` +
`CF_AUTH_BASE` (verify via `/health` `takeover` booleans).

## Why

The VM server (~35 routes) and the CF Workers surface (~500 routes) both
accept writes. Without replication they diverge silently. This design
makes each side emit a transactional outbox of its durable writes and
apply the peer's events idempotently, with explicit conflict rules per
entity instead of "last HTTP request wins by accident".

## Event schema (identical both directions)

```json
{
  "entity": "account|settings|room|room_favorite|chat_thread|chat_message|wishlist_item|announcement",
  "entityId": "vm:123",
  "op": "upsert|set|append|delete",
  "payload": { "...": "entity-specific, references use replication ids" },
  "version": 1234,
  "origin": "vm",
  "idempotencyKey": "vm:account:vm:123:1234",
  "createdAt": 1766500000000
}
```

- `entityId` is origin-scoped (`<origin>:<localId>`) because local
  AUTOINCREMENT ids collide across the two databases. Announcement is the
  exception: `entityId` is the numeric `announcementId` the client
  already knows (collision risk noted below).
- `version` is a **lamport clock** per origin, persisted, advanced on
  every local enqueue and on observing a higher remote version. It is
  only comparable within the (version, origin) ordering rule below — it
  is not wall-clock time and must never be displayed as such.
- `origin` is `vm` on this side, `cf` on the Worker side. Set once per
  deployment (`REPL_ORIGIN`), never changed: existing `replication_id`s
  embed it.
- Payload cross-references (`creatorReplicationId`,
  `memberReplicationIds`, `threadReplicationId`, …) always use
  replication ids, never local row ids.

## What replicates, what never does

| Entity | Op | Conflict rule |
|---|---|---|
| `account` (profile: username, displayName, email, createdAt) | upsert | LWW (version, origin); username immutable on update; username held by a different replication id → `conflict` |
| `settings` (per-account key/value) | set | LWW (version, origin) |
| `room` (name, description, creator, accessibility, image) | upsert | LWW; `visits` counter never replicated, preserved locally |
| `chat_thread` (name, member set) | upsert | LWW; membership is set-state (full member list) |
| `announcement` | upsert / delete | LWW with tombstone: stale create cannot resurrect a delete |
| `room_favorite`, `wishlist_item` | set `{present: bool}` | LWW; **explicit set-state, never a toggle** — replay cannot flip twice |
| `chat_message` | append | Append-only; dedupe by idempotency key / replication id; origin `createdAt` preserved |

**Never replicated, enforced by an entity allowlist on both enqueue and
apply (anything else is `rejected`):**

- **Econ/balance/wallet/currency/purchases/store catalogue.** There is no
  balance entity in the event vocabulary at all, so a bug or a compromised
  relay token cannot mint or move currency through replication. Econ
  stays single-writer on CF until a separate, deliberate design says
  otherwise.
- Password hashes, sessions/tokens. A replicated account is a profile
  shadow whose local `pass_hash` is a sentinel that can never log in.
  **Consequence:** a user who signs up on the VM cannot log in on CF (or
  vice versa) until credential sync is designed separately (options:
  auth always proxied to origin, or a dedicated encrypted credential
  channel — both need an explicit decision, neither is in this lane).
- Presence/heartbeats (ephemeral), client-commands (ephemeral delivery;
  replicating would double-deliver).

## VM-side endpoints (implemented)

All require `Authorization: Bearer $REPL_TOKEN`; unset token = `503`
(disabled), wrong token = `401`, constant-time compare. Writes enqueue
regardless of whether the token is set, so enabling the relay later
loses nothing. `GET /health` includes `replication.outboxPending` for
lag alerting, plus a proven-only `replication.healthy`: true only when
the token is configured, at least one inbound event has actually
applied, the outbox is drained, and inbound contact is within
`REPL_HEALTH_STALE_MS` (default 15min). A seeded snapshot alone is
`state:"unproven"`, never healthy; `state`/`reasons` and lag fields
(`outboxLagMs`, `oldestPendingAt`, `lastAppliedAt`, `lastEventAgeMs`)
name exactly what is unproven.

Seeded identity adoption: `sync.mjs` seeds the VM DB from CF D1
preserving CF numeric ids, but those rows are scoped `vm:<id>` while CF
backfill emits `cf:<id>`. An inbound event adopts the seeded row in
place when the numeric id matches and corroborating fields agree
(account: username + email/createdAt; room: creator + name/createdAt;
thread: two of member-set/createdAt/name; message: thread+author+body)
— local id, `pass_hash` and visits survive, pending
outbox/entity-version/settings references are remapped to `cf:<id>`,
and the result carries `adopted:"cf:<id>"`. Uncorroborated same-id
rows are never adopted (account `conflict`, others insert distinct).

- `POST /replication/apply` `{events:[…]}` (max 500) →
  `{results:[{idempotencyKey, status, reason?}]}`. Each event applies in
  its own transaction; one bad event never blocks the batch. Applied
  events are **never re-enqueued** (no echo). Events whose `origin`
  equals our own are dropped as `duplicate/self_origin`.
- `GET /replication/outbox?after=<id>&limit=<n>` → pending events in id
  order + `nextCursor`.
- `POST /replication/outbox/ack` `{ids:[…]}` → marks delivered
  (idempotent).
- `POST /replication/outbox/prune` `{deliveredBeforeDays}` → deletes
  *delivered* rows only. Undelivered events are never auto-dropped.
- `GET /replication/status` → origin, lamport, pending/delivered/applied
  counts.

Apply statuses and what the relay must do with each:

| Status | Meaning | Relay action |
|---|---|---|
| `applied` | written | ack |
| `duplicate` | idempotency key (or chat replication id) already seen | ack |
| `stale` | lost LWW to a newer (version, origin) | ack |
| `rejected` | malformed / non-replicated entity (e.g. `balance`) | ack + log (poison; retrying cannot help) |
| `deferred` | referenced row not here yet (out-of-order) | **do not ack**; retry with backoff — it applies once the parent event lands |
| `conflict` | username held by another account | **do not ack**; retry a bounded number of times, then dead-letter for manual merge |

`deferred`/`conflict` are deliberately not recorded in `applied_events`,
so redelivery re-evaluates them instead of returning `duplicate`.

## CF-side spec (to implement in the Worker)

### D1 schema additions

```sql
CREATE TABLE outbox(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL, entity_id TEXT NOT NULL, op TEXT NOT NULL,
  payload TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0);
CREATE INDEX idx_outbox_pending ON outbox(delivered_at, id);
CREATE TABLE applied_events(
  idempotency_key TEXT PRIMARY KEY, entity TEXT NOT NULL,
  entity_id TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL,
  result TEXT NOT NULL, applied_at INTEGER NOT NULL);
CREATE TABLE entity_versions(
  entity TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL,
  origin TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, PRIMARY KEY(entity, entity_id));
CREATE TABLE replication_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- on each replicated table (accounts, rooms, chat_threads, chat_messages):
ALTER TABLE accounts ADD COLUMN replication_id TEXT;
CREATE UNIQUE INDEX idx_accounts_repl ON accounts(replication_id)
  WHERE replication_id IS NOT NULL;
-- …same for rooms / chat_threads / chat_messages; plus replicated_settings
-- if CF has no settings table yet (account_replication_id, key, value,
-- version, origin, PK(account_replication_id, key)).
```

Exact table/column names on the CF side must be mapped to the real D1
schema at implementation time — the shapes above mirror the VM side so
the apply logic can be ported 1:1 from `replication.mjs` (it is
dependency-free and the SQL is standard).

### Worker endpoints (mirror of the VM ones)

- `POST /replication/apply` — same request/response/status contract.
  Auth: `Authorization: Bearer <REPL_TOKEN>` from a Worker secret
  (`wrangler secret put REPL_TOKEN`), constant-time compare, `503` when
  unset. This route must be excluded from any public routing/cache rules
  and must not accept user session tokens.
- `GET /replication/outbox`, `POST /replication/outbox/ack`,
  `GET /replication/status` — same contract, for the reverse relay.
- Every CF write route for a replicated entity must enqueue in the same
  D1 transaction as the write. **Done via D1 triggers** (migration 0032 /
  lazy install) instead of per-route wiring: whichever worker writes the
  row, the trigger enqueues the resulting set-state (favorite/wishlist
  toggles included) atomically. Econ tables have no triggers and enqueue
  nothing. Exception: `settings` (KV, no D1) — see Status.

### Relay (implemented: `vm-server/replication-relay.mjs`)

Run it on the VM host (it can reach both sides; CF burn is one batch per
interval per direction):

1. `GET vm/replication/outbox?after=<cursor>&limit=<batch>` in id order
2. `POST cf/replication/apply` with those events
3. Ack on the VM exactly the ids whose status is
   applied/duplicate/stale/rejected; leave deferred/conflict pending.
4. Reverse direction identically (pull CF outbox → VM apply → ack CF).
5. Transport failure: exponential backoff (interval → 60s cap) in loop
   mode. deferred/conflict attempts are tracked in the relay state file
   (`REPL_RELAY_STATE`); after `REPL_RELAY_MAX_ATTEMPTS` (default 20)
   passes the event is dead-lettered — logged every pass, no longer
   sent, never acked or dropped — until a human merges it and acks the
   id manually on the source. Losing the state file only resets attempt
   counts; the outboxes remain the source of truth.
6. Alerting: watch `outboxPending` on both `/replication/status`
   endpoints (and `GET /health` on the VM) plus DEAD-LETTER log lines.

Ordering: the relay sends in outbox id order, which is causal per origin,
so `deferred` should be rare (only cross-origin references, e.g. a CF
chat message in a VM-created thread whose thread event is still in
flight the other way). The apply side tolerates any order regardless.

### Bootstrap / backfill (implemented both sides)

Existing rows have no events. VM: `REPL_BACKFILL=1` once at startup
(guarded by `backfill_done`). CF: `POST /replication/backfill`
(token-gated, same guard, `{force:true}` to re-emit). Both emit ordinary
upserts/appends in dependency order (accounts first, messages after
threads), skip rows whose last writer was the peer, and never echo.
Sequence to enable replication:

1. Deploy the api worker with this code; set `REPL_TOKEN` (below).
2. Start the VM server once with `REPL_BACKFILL=1` and `REPL_TOKEN` set.
3. `node replication-relay.mjs --bootstrap --once` — checks both
   statuses (installs CF triggers), runs the CF backfill, then one sync
   pass both ways.
4. Verify counts on both `/replication/status` endpoints converge and
   `outboxPending` drains to 0 (minus any dead-letters).
5. Run the relay loop under the host's process supervisor.

### Secure env plan (no secret values in repo/chat/files)

One shared secret, three homes, set through each platform's secret store:

| Where | Name | How |
|---|---|---|
| CF `api` worker | `REPL_TOKEN` | `wrangler secret put REPL_TOKEN` (or dashboard → worker → Settings → Variables and Secrets, type Secret). Optional `REPL_ORIGIN=cf` var — set once, never change. |
| VM server (CMO app settings) | `REPL_TOKEN`, `REPL_ORIGIN=vm`, `REPL_BACKFILL=1` (first boot only) | Host app-settings/environment UI, marked secret where supported. Remove `REPL_BACKFILL` after the first boot (the guard makes it harmless, but keep intent clear). |
| Relay process (same VM host) | `REPL_TOKEN`, `REPL_CF_BASE=https://<api-worker-host>`, `REPL_VM_BASE=http://127.0.0.1:<vm-port>` | Supervisor env/secret store. Relay refuses non-https bases except localhost and never logs the token. |

Generate the token once in a password manager / secure-entry flow
(32+ random bytes, e.g. `openssl rand -hex 32` run by the operator in a
private terminal — the value must not pass through chat, commits, or
plain files). Rotation: set the new value on CF, VM, and relay, then
restart VM + relay; endpoints 401 in between, outboxes keep accumulating
safely (nothing is lost, delivery just pauses). The token gates only
`/replication/*`; it is not a user/session/admin credential and must not
be reused as one. Migration 0032 is optional if the lazy trigger install
runs (first authenticated `/replication/*` call); applying it manually
needs the source tables + `announcement.target_account_ids` to exist
(deploy the api worker once first — see the migration header).

## Known limitations / decisions still needed

1. **Credentials don't replicate** (by design, above). Mitigated
   Lane D: sentinel-hash login verifies once against CF auth
   (`CF_AUTH_BASE`) and plants a local scrypt hash, so post-seed CF
   signups can log in on CMO and keep logging in through a later CF
   outage. Residual gap: a sentinel account that never logs in
   while CF is up is locked out during an outage. Designed closure
   (not built): dedicated encrypted credential channel — AES-256-GCM
   ciphertext of the hash under a separate `CRED_SYNC_KEY` secret on
   both hosts, enqueued only by auth/VM signup+password-change code
   (never triggers, never plaintext hash in outbox/logs), applied
   only onto sentinel hashes, plus shadow-account adoption on CF
   for VM-origin signups. Needs explicit security sign-off.
2. **Announcement ids** are timestamp-derived int32s on both sides;
   simultaneous creates could collide into one entity and LWW would keep
   one. Fix by namespacing id ranges per origin if announcements ever
   get created on both sides routinely.
3. **Room visits / counters** don't replicate; each side shows its own.
4. **No deletes** for accounts/rooms/threads/messages yet (no such routes
   on the VM). When delete routes appear, they must enqueue `delete`
   ops with tombstones, following the announcement pattern — a hard
   delete with no event will resurrect from the peer.
5. **Settings** apply + storage exist on the VM, but there is no VM
   settings write route yet; CF-originated settings land in
   `replicated_settings` until a route reads them.
6. Chat members that don't exist as local accounts are dropped from the
   thread payload (the VM currently allows member ids with no account);
   the peer therefore sees only real accounts as members.
7. Email addresses replicate as part of the account profile (needed for
   login lookup on the peer once credentials are solved). The channel is
   token-authenticated; run it over HTTPS only.
8. Pre-existing, out of scope but adjacent: `POST /api/client-commands`
   on the VM is unauthenticated. Replication does not touch it, but it
   should be gated before the VM is public-facing.

## Verification checklist for CF implementation

Port `replication.test.mjs` scenarios against the Worker apply endpoint:
duplicate delivery, out-of-order (stale LWW, deferred-then-applied chat,
announcement tombstone), equal-version origin tiebreak, username
conflict, toggle replay as set-state, econ/unknown entity rejection,
self-origin drop, no echo into outbox, ack idempotency, backfill-once.
Then a two-way smoke: signup + room + favorite + chat on VM appear on CF;
same in reverse; kill the relay mid-batch, restart, confirm no duplicates
and no loss.
