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
`cf_account_id` profile-shadow link). **Not yet done:** CF write routes do
not enqueue (the audit job below), no backfill snapshot, no relay, nothing
deployed — nothing here is live until `REPL_TOKEN` is set on the Worker, a
relay runs, and enqueue wiring lands.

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
lag alerting.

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
  D1 batch/transaction as the write. **This is the big CF-side job**: the
  Worker surface is ~500 routes, but only routes that mutate the eight
  entities above enqueue — audit by entity, not by route count. Toggle
  routes (favorite, wishlist, like/follow equivalents) must enqueue the
  resulting set-state, not the toggle. Econ routes enqueue nothing.

### Relay

One small relay process (cron-triggered Worker, or a loop on the VM —
VM-side loop is simpler: it can reach both, and keeps CF request burn
to one batch per interval):

1. `GET vm/replication/outbox?after=0&limit=200`
2. `POST cf/replication/apply` with those events
3. Ack on the VM exactly the ids whose status is
   applied/duplicate/stale/rejected; leave deferred/conflict pending.
4. Reverse direction identically (pull CF outbox → VM apply → ack CF).
5. Backoff on transport failure; alert when `outboxPending` grows or the
   oldest pending event ages past a threshold (e.g. 15 min). Bound
   retries per event (track `attempts`); dead-letter conflicts after N
   attempts for manual merge — never silently drop.

Ordering: the relay sends in outbox id order, which is causal per origin,
so `deferred` should be rare (only cross-origin references, e.g. a CF
chat message in a VM-created thread whose thread event is still in
flight the other way). The apply side tolerates any order regardless.

### Bootstrap / backfill

Existing rows have no events. VM side: `REPL_BACKFILL=1` once at startup
emits a one-time snapshot (guarded by a state flag; only locally-originated
rows, so peer rows are never echoed back under our origin). CF side needs
the equivalent one-time snapshot job before the relay starts, or the two
databases start from different baselines and only converge for new
writes. Run backfills on both sides, then start the relay, then verify
counts (accounts/rooms/threads/messages) match within in-flight lag.

## Known limitations / decisions still needed

1. **Credentials don't replicate** (by design, above). Login remains
   origin-bound until decided otherwise. This is the main user-visible
   gap.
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
