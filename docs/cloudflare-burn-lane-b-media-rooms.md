# Cloudflare burn — lane B: RipoBot poll + photos/rooms/chat/store/watch

2026-12-23. Companion to lane 1's server poll/fan-out cuts and the plugin
request-budget branch. Target context: 500 players × 20h against the 100k
req/day Workers free quota = 10 req/player-hour average, so every repeated
read must be cached, batched, or capped; D1 rows-read is the second wall.

## RipoBot status poll (bot host, not this repo)

`commands/fluxstatus.js` + `index.js` on the bot host:

| | Before | After |
|---|---|---|
| Samples | 12 per 30s cycle (`?t=` cache-buster) | 1 per 60s, no cache-buster |
| Requests/day/guild | 34,560 (35% of quota) | 1,440 (−95.8%, saves 33,120/day) |
| On 429 | kept polling 24/min through the dead quota | exponential backoff 5→10→20→40→60min cap, 0 requests while backing off; other errors 1min doubling |
| Count accuracy | 12-sample union + 5min sticky | 5min sticky union across 1-min cycles (same flap protection); on error channels keep last true count, never flap to 0 |

Verified live after restart: logged in, 1 sample → 429 → `backing off 300s`,
next ticks silent; then 600s, 1200s. 3 requests in 22 min vs ~528 before.
Count refresh resumes on first success after quota reset (midnight UTC).

## This branch (fix/lane-b-media-rooms-cuts, off main)

| Surface | Before (per action) | After |
|---|---|---|
| Room/player photo feed, player feed, own photos | 1 req, but D1 read **every** photo row of the room/player (JSON-parsed in isolate), sliced in memory; `take` unclamped | SQL filter/sort/`LIMIT`+`OFFSET`: ≤100 rows returned; route+domain clamp `take` 1–100, `skip` ≥0 |
| Social photo feed / slideshow | negative `take` → `LIMIT -1` = **unlimited** full-table read | clamped in domain (`clampPage`) + route; ≤100 (+25 over-fetch) |
| Rooms hot/trending/recommended/recent/search/autocomplete | 1 req + full scan of all listable rooms, parse all blobs, slice — every Watch/rooms open, every search keystroke | 15s per-isolate memo (shared in-flight promise, errors never cached), invalidated on room create/clone/rename/describe/image/tags/delete/cheer/favorite; `Cache-Control: no-cache` bypasses. Repeat opens in window: 0 D1 rows |
| Rooms list `take`/`skip` | unclamped (huge/negative windows, hydrate everything) | `take` 1–100 (autocomplete 1–20), `skip` ≥0 on all list routes |
| Watch: video catalog / resolve / stream redirect | no cache headers (stream comment promised long-lived cache, header missing) — 1 Worker req per open/play | catalog+resolve `public, max-age=300`; stream 302 `public, max-age=86400` |
| Watch/Play/Store layouts (discovery pagesource) | static file, etag only — 1 Worker req per open | `public, max-age=300` + etag revalidation |
| Store: commerce SKU catalog (17KB static) | no cache header — 1 req + 17KB per store open | `public, max-age=3600` |
| Images (`img` worker) | edge cache keyed by raw URL: any junk param (`?t=random`) minted a variant re-paying blob read + WASM resize; caller `Authorization`/`Cookie` forwarded to canonical host; stub vs RSA signature shared one cache entry | key normalized to width/height/cropSquare/sig (+signing mode); credentials stripped before upstream fetch |
| Chat | already sound: single-query thread list, `LIMIT`, messageCount clamped ≤100, members ≤50 | no change (fan-out batching is lane 1) |
| Store thumbnails | 256px serving is on `fix/store-thumbnails-fast`, not main | not duplicated here |
| Photo upload | 16MiB cap already enforced | no change |

## Bugs found

1. **Negative `take` = unlimited read** (social feed, slideshow domain):
   SQLite `LIMIT -1` returns everything. Fixed by clamping.
2. **Error-as-empty avoided**: room-list memo evicts rejections; img timeout
   already 503s instead of placeholder; bot keeps last count on 429.
3. **Signature cache poisoning**: toggling real RSA signing would have served
   the cached placeholder signature (edge cache survives deploys). Signing
   mode is now part of the cache key. This also fixes a pre-existing img
   test failure on main (38/39 → 39/39).
4. **Credential forwarding** to the canonical image host (auth/cookie). Stripped.
5. Pre-existing failures on main, untouched: rooms suite 7/147
   (ownedby/me, experience, autocomplete, search #community, hot tag=new,
   hot tag=community, similar).

## Tests

- img 39/39, videos 7/7, commerce 10/10, discovery 35/35.
- rooms: same 7 pre-existing failures as main; the 3 tests asserting instant
  presence/cheer freshness now use the documented `no-cache` bypass /
  interaction invalidation and pass.
- api image/photo/slideshow/feed tests: 27/27 targeted pass. (Full api suite
  run overlapped a worktree checkout/reapply and showed 26 failures; not
  attributed — rerun before merge.)
- tsc clean for videos/discovery/commerce/img; rooms has one pre-existing
  `sql?raw` type error on main.

## Not done / next

- Hot/trending counts can lag ≤15s per isolate (documented tradeoff;
  `no-cache` bypass exists). Room creation invalidates only its own isolate.
- `getPlayerFeed` tagged-in arm still scans (no index for `TaggedPlayerIds`);
  result is now bounded but D1 rows-read is not. Needs a tag table or index.
- Missing-thumbnail fallback is `no-store`: every view of a missing image
  pays a Worker request. A short negative-cache TTL would cut store-grid
  burn but delays a real upload appearing under the same key.
- 500×20h still does not fit 100k/day on polling alone (Tim/Tony concur:
  ~10 req/player-hour budget) — plugin poll cuts + these caches are
  necessary, not sufficient, if concurrency really hits 500.
