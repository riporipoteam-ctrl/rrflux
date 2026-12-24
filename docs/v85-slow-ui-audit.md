# Slow-UI deep audit — Watch/profiles/home/settings/chat (2026-12-24)

Base: e412c63 (v1.1.84). No prod requests made (D1 near cap); everything is
code audit + local tests. Tim (Hydrogen) and Tony (Helium) were consulted at
`--thinking xhigh`; both primaries and Flash returned HTTP 503 and the
answers came from Flash-Lite fallbacks (Tim: gemini-3.5-flash-lite, Tony:
gemini-flash-lite-latest). Their ranking (serial D1 chains, json_extract
scans, Authorization cache bypass, missing SignalR invalidation) was used as
a checklist only — every claim below was re-verified in code, and two of
their generic claims are wrong here: auth is local HS256 verification (no
D1/JWKS per request, `packages/jwt/src/jwt.ts`), and mono dispatch is
in-process (no service-binding hop per page).

## Ranked root causes

### 1. Edge cache keyed per-token + 2s background refresh = D1 rebuild per open
`apps/api/src/api.app.ts:107` and `apps/rooms/src/rooms.app.ts:1160` (base):
authed entries were keyed by a hash of the Authorization header and
background-refreshed when older than **2 seconds**, although the responses
declare `max-age=120`. The feeds are identical for every caller, so no two
players shared an entry, every token refresh went cold, and the refresh
rebuilt the feed from D1 on effectively every page open. Serve-stale hid the
latency; it did not save D1 rows — a direct contributor to the D1 daily cap
at ~210 accounts. A rooms hot-feed rebuild is ~5 queries (listable room
blobs + all their tags + presence counts + interaction aggregate + page
hydration), rows ≈ listable rooms + tags + interactions, mitigated only by
the 15s per-isolate memo (`packages/domain/src/rooms-db.ts:3752`).

**Fix (this branch):** one shared `withPublicEdgeCache` middleware
(`packages/hono-helpers`): shared URL key for responses declaring
`public` (never `private`/`no-store`, cookie requests bypass, set-cookie
never stored), instant serve, background refresh at the response's own
freshness lifetime capped at 60s for minute-scale feeds / 15min for
hour-scale config, deduped per key per isolate, `Cache-Control: no-cache`
bypasses. Rebuilds drop from per-player-per-open to per-colo-per-minute.
Trade-off: a public feed can lag up to ~60s behind a like/edit/occupancy
change (lists already lag 120s; rooms publicFeed already serves 60s fresh /
180s stale).

### 2. Accounts/clubs public headers were inert — no Cache API at all
Workers bypass the shared cache unless the worker uses the Cache API (the
api/rooms comments say this). `accounts` and `clubs` set
`Cache-Control: public` on profile/bio/search/stats/creator-cards and club
browse/members (`apps/accounts/src/accounts.app.ts:679`) but had zero
`caches` references, so every profile/club open hit D1: profile = account +
bio (separate calls from the client), public profile aggregate = 2 waves /
~8 queries incl. an econ hop; `/fluxsocial/stats` = presence scan + full
`COUNT(*)` over account per call.

**Fix:** same middleware mounted in accounts + clubs. Private/no-store
(self, bulk, session routes) are never stored.

### 3. Image/invention public feeds had no cache header at all
Room photo feed, player photos/feed, slideshow
(`apps/api/src/routes/images.ts`) and invention toptoday/featured/search
declared no Cache-Control, so the api edge cache never stored them. Behind
them are the remaining full scans: slideshow/social feed filter
`json_extract(data,'$.Type')`/`$.Accessibility` with no generated column or
index (`packages/domain/src/images-db.ts:623,792,820`) — SQLite walks the id
index filtering until LIMIT matches, so rows read ≈ images scanned until
enough ShareCamera rows are found (thumbnails dominate the table). Player
feed adds an unindexed `json_each(TaggedPlayerIds)` arm (:654).

**Fix:** `public, max-age=30, SWR=120` (slideshow 60/300) on those feeds —
one rebuild per colo per ~30s instead of per open. The index fix is NOT in
this branch (see below).

### 4. Subscribe/friend/profile not realtime — missing invalidation frames
`POST /api/players/v1/:id/subscribe|unsubscribe`
(`apps/api/src/routes/social.ts:805ff`, base) wrote D1 and returned, pushing
nothing; the clubs route pushes AccountUpdate/SelfAccountUpdate and proved
(take-15) AccountUpdate alone does not move the viewed profile. Friend
mutations pushed RelationshipChanged but no RelationshipsInvalid refetch
signal. **Already fixed in the parallel lane** `fix/realtime-profile-ui`
(0ae7305: CreatorClubSubscriptionUpdate + ClubMembershipUpdate from both
subscribe routes, RelationshipsInvalid on friend/flag changes, social
no-store). This branch deliberately does not duplicate it; merge both.
Remaining there: subscribe still does 3 serial D1 writes (insert + two
reputation updates, social.ts:830-842) — batch them in that lane.

### 5. Chat send serial depth
Send was: membership check (1 trip) → insert+latest batch (1) →
mark-read ∥ thread+messages re-read (2 queries, 50 messages). Depth 3,
~4 queries, plus the hub fan-out in `waitUntil` (already off-path) and a
900ms race bound. Room chat delay is not this path (in-room chat is
Photon/Tachyon); DM/group send delay is.

**Fix:** membership gate folded into the insert
(`postMessageIfMember`, INSERT…SELECT…WHERE EXISTS in the same batch) —
depth 2, one fewer round-trip per send, no race with concurrent removal.
The thread re-read stays: the client re-renders the conversation from
`chatThread` in the response and does not fold the HTTP response into its
cache, so it cannot be dropped server-side.

### 6. Viewer-dependent response labelled public (leak risk, fixed)
`GET /api/customAvatarItems/v2/fromCreator/:id` includes the creator's
unpublished items when the bearer is the creator, but the blanket
customAvatarItems middleware labelled every GET `public, max-age=300`. The
old auth-scoped key was the only thing preventing a shared-cache leak; with
a shared key it would have served unpublished items to everyone. Now
explicitly `private, no-store`.

## Already good (verified, not redone)
- Rooms publicFeed leader/shared cache for allowlisted feeds (60s fresh,
  180s stale, authed shared read/populate on, `public-feed.ts:418`).
- Lists algorithmic rows shared-cached 120s (v83); discovery sections
  edge-cached; econ storefront edge-cached per release/build/weekend.
- Plugin: heartbeat throttled to 120s with local replay, static bootstrap
  disk cache, in-flight GET dedupe, image disk cache 7d
  (`game/plugin-src/Patches/RequestBudgetPatch.cs`). No plugin polling
  loop feeds UI pages; presence/settings/chat updates ride SignalR.
- Settings: KV + hub mirror + write-through read-your-write (v84); write
  still waits on KV put + ≤250ms hub window before answering.
- Match enterRoom: parallel reads, visit/friend fan-out deferred.
- Relationships/presence/subscription tables are indexed; friend reads are
  single queries (OR over requester/target uses both indexes).

## Not in this branch (needs owner/deploy-window call)
- **Image generated columns + composite index** for slideshow/social feed:
  `ALTER TABLE image ADD COLUMN type/accessibility GENERATED ALWAYS AS
  (json_extract(...)) VIRTUAL` + `CREATE INDEX (type, accessibility, id
  DESC)`. One-time index build scans the image table (rows-read cost) and
  every image write then maintains one more index. Ship as an img-worker
  migration after the D1 daily reset, never at 88% cap. Until then the 30s
  edge cache bounds the scan to ~2/min/colo.
- **Single global hub DO** carries chat fan-out, presence, settings
  mirror and broadcasts (every profile mutation broadcasts to all sockets).
  Fine at current scale; it is the serialization point to watch at 500.
- **500 players × 20h does not fit free-tier HTTP** (see
  v83-speed-lane-b math). Instant must keep coming from SignalR + shared
  cache, not polling. CMO primary remains the durable fix; replication is
  not live, so nothing here flips primary.
- Client/plugin: no change required for this branch. A plugin-side
  stale-while-revalidate GET cache for Watch feeds would cut Worker
  requests further but risks serving pre-press state; not proposed here.

## Publish gate
Deploy Workers after D1 reset; then verify on the player's surface:
Watch/Play second open instant, profile re-open instant, subscribe button
flips in place (with the realtime lane merged), chat send appears without
delay. No live timing is claimed from this audit.
