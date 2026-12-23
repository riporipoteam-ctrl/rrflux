# Cloudflare burn — lane CF: heartbeat piggyback, static assets, chunking

2026-12-23. Companion to `cloudflare-burn-2026-12-23.md` (lane 1) and
`cloudflare-burn-lane-b-media-rooms.md` (lane B). Counted requests are
inbound requests that invoke a Worker; Cache API / isolate caches / ETags
do NOT cut them (the Worker already ran) — they only cut D1/CPU. The cuts
below that reduce counted requests are the piggyback and the static
assets; the rest cut D1 work or fix scale bugs found while auditing.

## The 500 × 20h math, honestly

Free plan: 100,000 counted requests/day.

- 500 players × 20h = 10,000 player-hours/day → budget is
  **10 req/player-hour all-in** (launch, images, chat, matchmake,
  telemetry, everything).
- Steady state before this lane (plugin request-budget already landed):
  presence heartbeat 1/120s = 30/hr + client-command poll 1/120s = 30/hr
  = **60/hr → 600k/day, 6× quota**, before a single launch or thumbnail.
- After this lane (piggyback): heartbeat only = **30/hr → 300k/day,
  still 3× quota.**
- Heartbeat at 240s = 15/hr → 150k/day. At 360s = 10/hr → exactly 100k
  with zero headroom for anything else, and quit/online detection lags
  up to the 900s presence TTL. There is no polling cadence that fits
  500×20h on free Workers.
- What does fit, in order:
  1. **Presence + commands over the existing notify WebSocket**
     (negotiate + upgrade ≈ 2 counted requests per session, then push).
     The hub, hibernation and fan-out already exist; the missing piece is
     client/native support for sending presence over it and a server
     presence writer keyed to socket lifecycle. This is the only
     free-tier shape that fits with headroom.
  2. **VM front door** for the hot paths (the vm-server lanes) — moves
     the burn off Workers entirely; capacity then is the VM's problem.
  3. **Paid Workers** ($5/mo, 10M req/month per DEPLOY_CHECKLIST):
     500×20h at 30/hr = 300k/day ≈ 9M/month — fits, barely, only with
     the piggyback (at 60/hr it is 18M/month and does not fit).
- Second wall, D1 rows written (100k/day free): presence TTL refresh is
  ~1 write/600s/player = 6/hr → 60k/day at 10k player-hours, before
  matchmake/chat/visits/reports. Even if counted requests were solved,
  presence writes alone eat most of the D1 write budget at that scale —
  another reason presence belongs on the WS/DO, not D1.

## This lane

| Surface | Before | After |
|---|---|---|
| Client commands (plugin clients) | separate poll 30 req/player-hr | piggybacked on the heartbeat (`x-flux-commands: 1` → `clientCommands` field, drained by match from the shared D1 queue); poll only runs if no piggyback seen for 5 min. **−30/hr, steady state 60→30/hr** |
| Client commands (native/other) | poll 30/hr | unchanged until the native patch sends the header; server side is ready and opt-in, legacy payload byte-identical without it |
| Owner-active command latency | 5s fast poll for 2 min | 5s fast heartbeat for 2 min (same cost, replaces the fast poll) |
| datacollection `GET /sampling` | 1 counted req/session | static-asset snapshot, 0 counted |
| moderation `GET /voice/config` | 1 counted req/voice setup | static-asset snapshot, 0 counted |
| platformnotifications `GET /config/categories` | 1 counted req/startup | static-asset snapshot, 0 counted |
| api `GET /api/versioncheck/islandedversions`, `GET /voice/config` | 1 counted req/launch each | static-asset snapshots, 0 counted (plugin already disk-cached these; native/first-launch now free too) |
| platformnotifications authed stubs | no cache header | `private, max-age=3600/300` |
| www `GET /api/profile/:username` | 3 D1 queries per open | 10s isolate cache (404s never stored); burst opens = 0 D1 |
| match `GET/POST /player`, accounts `/account/bulk` | unbounded id list → unbounded D1 chunk queries per counted request | capped at 1000 ids (truncate, not 400) |

D1 note: the piggyback drain is one SELECT per heartbeat replacing the
poll's one SELECT per poll — D1 reads unchanged, counted requests halved.

## Bugs found while auditing

1. **Social feed friend list unchunked + bind-shifted**
   (`getSocialFeedImages`): >97 friends exceeded D1's 100-parameter cap
   and 500'd the feed; and the IN list was numbered from `?1` while `?1`
   was the Type bind, so friend ids shifted by one — the last friend's
   friends-visible photos never showed, and account 1's did, for
   everyone. Now chunked (parallel, deduped, re-sorted), with a
   regression test enforcing the bind cap.
2. **Unchunked IN lists** in `getUsernames`, `getRoomNames`,
   `getPhotosHiddenAccountIds`, `getSavedImagesByNames` — same
   >100-bind 500 waiting at scale (club galleries, feed pages). Now
   chunked via a shared `selectInChunks`.

## Not done / next

- **Telemetry**: `datacollection` sampling answers `{}` = "sample
  everything at built-in default rates", and every `POST /data/event(s)`
  counts while the events are discarded. The rate is unmeasured and the
  sampling format that would turn it down is unknown — guessing a payload
  risks a client retry loop, so this needs one captured session or
  dashboard per-worker numbers before touching it. Potentially a large
  steady burner hiding in plain sight.
- **img `run_worker_first: true`**: every thumbnail hit counts, even
  static ones. Narrowing it would serve full-size originals asset-first
  (skipping the resize), trading counted requests for bandwidth and
  slower grids; the plugin's 7-day image disk cache already kills
  repeats. Left as-is deliberately.
- **Native patch-2026** needs the same `x-flux-commands` opt-in (and
  heartbeat throttle parity) for the shipped 2026 client to get the
  −30/hr; that code is a separate repo/submodule, not in this lane.
- Presence-over-WS (the actual 500×20h fix) is a protocol change, not a
  patch; scoped above, not attempted here.
