# v83 speed lane B — Watch/UI pages + chat sync

2026-12-24. Base: origin/main f9e60e2 (snow UI). No prod requests made;
D1 was at 88% — everything below is code audit + local tests.
Tony (Gemini Helium, --thinking xhigh) consulted, no fallback.

## Budget math (why not "poll faster")

500 players x 20h = 600,000 player-minutes vs 100k Workers req/day free
= ~1 HTTP req / 6 min / player across ALL endpoints. Heartbeat alone at
30/hr models 300k/day. Instant therefore has to come from the existing
SignalR WebSocket hub (frames don't count as Worker requests; handshake
is 1 req) + edge/isolate caching of Watch reads — never from faster
polling. Tony concurred; his one correction to earlier plans: edge cache
via `caches.default` still costs a Worker invocation per hit (it saves
D1/latency, not quota), and Durable Objects on free tier are the fan-out
bottleneck, so batch hub RPCs (already done for chat in lane 1, merged).

## Audit findings

Already good on main (verified, not redone): chat fan-out is one batched
`notifyPlayers` hub RPC, pushed via `waitUntil` off the sender's path;
thread list is one indexed query with denormalized `latest_message_id`;
discovery page sources + `/sections/bulk` are edge-cached
(max-age=300, SWR) with per-isolate parsed-section memo; rooms lists
have a 15s isolate memo; api Watch GETs serve stale instantly with a
background refresh; mono dispatch is in-process (1 invocation total).

Bugs/gaps found and fixed in this branch:

1. **Chat frames lost pre-handshake (minutes-late chat).**
   `NotificationsHub.deliverToPlayer` sent invocation frames to sockets
   that had not finished the SignalR handshake and counted them
   delivered, so they were neither readable by the client nor queued in
   `pending` — the message surfaced only on the next refetch/poll.
   `broadcastToConnected` already gated on `handshakeDone`; the targeted
   path did not. Fix: skip non-handshaken sockets; delivered=0 queues,
   and `completeHandshake` already flushes pending. Regression test added.
2. **Lists edge cache never hit for real players.** The lists worker
   cached only unauthenticated GETs; the game client sends Authorization
   on Watch opens, so every algorithmic row rebuilt its ranking/catalog
   draw from D1 per open. Fix: authenticated GETs to
   `/algorithmiclists/:slug` are cacheable when the row is
   caller-independent — all rows except `PERSONAL_ROW_FEEDS`
   (`recentlyvisited`). Curated lists (can carry private lists) and
   personal rows stay uncached when authenticated. TTL unchanged
   (public, max-age=120, SWR=600): ranking rows can lag <=120s at edge.
3. **Chat send/open serial D1 round-trips.** `threadWithMessages` ran
   thread + messages sequentially; `sendToThread` ran mark-read then
   re-read sequentially. Both pairs are independent: now parallel, with
   the answered `lastReadMessageId` pinned to the posted message (mark
   still completes before the response). Saves 2 serial trips per send,
   1 per conversation open.

## Not done / proposed next (needs owner call)

- **Rooms authed cache rebuilds on-path after 2s** (`rooms.app.ts`),
  unlike api's serve-stale + background refresh. Aligning rooms to the
  api SWR pattern makes Watch/Play opens instant at the cost of <=one
  background rebuild per open (D1 burn, not quota). Recommend, with the
  refresh de-duped per key so 500 simultaneous opens don't stampede.
- **`postMessage` is insert + latest-pointer update** (2 trips). A D1
  trigger on `message` insert would make it 1, but only safe once the
  migration is applied before the worker deploy — deploy-order risk,
  not bundled here.
- **Player settings live in KV** (eventually consistent, up to ~60s
  propagation): a setting written on one isolate can read stale on
  another — a plausible "settings out of sync" contributor. Moving the
  settings bag to D1 (or read-your-write via isolate write-through)
  is a schema/product call.
- **500x20h does not fit free tier on HTTP at all** (see math). The
  durable fix remains CMO/vm-server as primary for chat/presence with
  Cloudflare as fallback, or a paid Workers plan. No polling increase
  should ship.
- Pre-existing on main, untouched: lists integration suite 2 failures
  (curatedlists/bulk placeholder row) and 1 lists tsc error
  (`placeholderCuratedList` arg type) — both reproduce without this
  branch's changes.

## Tests

- `vitest run apps/notify apps/chat apps/lists`: 232 passed, 2 failed
  (the pre-existing lists failures above, verified identical with the
  lists change stashed). Includes new pre-handshake queue/flush test.
- `tsc --noEmit`: notify clean, chat clean, lists 1 pre-existing error.
- Not published, not deployed; no live proof claimed.
