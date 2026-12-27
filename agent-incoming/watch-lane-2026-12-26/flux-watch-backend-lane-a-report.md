# Lane A — Flux Rec backend latency (Watch endpoints + room join)

Clean clone: `~/workspace/fluxrec/watch-backend-lane-a` (HEAD 3ffd3e2, uncommitted patch, 20 files + 4 new test/config files). NOT deployed, NOT pushed. Live workers are ahead of HEAD (cache headers + `x-feed-cache` live but not in HEAD; dirty tree in `rrflux/`), so this patch targets what is still missing live and must be merged against the dirty/live tree carefully.

## Live timings before (2026-12-26 ~12:35 CET, from Bob VM via proxy, unauthenticated, median of 3, new connection each)
Baseline: even 401/static = 550–750ms (TLS+proxy RTT dominates). Warm keepalive TTFB floor ~190–350ms.
Slowest: rooms/carousel/foryou 1104ms, rooms/recommendations 1099, rooms/hot 1072 (74KB), econ challenge/getCurrent 1072, api announcement 1018, rooms/search?query=rec 1025, api images/slideshow 994, POST rooms/bulk 70 ids 863, econ avatar/v4/items 885 (401), api gameconfigs/all 1008 (183KB), api config/v2 778, commerce catalog/all 748, econ toptoday 730 (39KB), rooms/bulk 701, accounts/bulk 700, ns discovery 669, playersettings 618 (401), match/player 728.
Warm keepalive excess over floor: challenge TTFB 732ms, toptoday first 677→228, announcement 550, recommendations 508, hot first 1019→210.

## Root causes
1. Every authed request paid a Secrets Store round trip (`JWT_SECRET.get()`), some handlers 2–3× (id+version+roles).
2. Room feeds: full listable-blob scan + parse + whole tag table, then SEQUENTIAL presence + stats queries, then hydrate (subrooms+saves+tags again+stats) = 6–7 D1 round trips. Search/autocomplete parsed every public room in memory despite `name_lower` column existing. Featured parsed every blob for 6 fields.
3. No edge cache on public feeds in HEAD (withCache helper existed but unused and buggy: `caches.open('default')`, would cache authed responses by URL, no Cache-Control stored).
4. Room join `enterRoom`: ~9 sequential round trips (lock, presence, version/secret, presence write, visit, fullness×2, friend-ids, presence re-read, DO notify) all before matchmake response. resolveRoomInstance: ban→version→presence sequential.
5. Settings: KV eventual consistency — PUT toggle then GET can read pre-toggle value (server-side cause of toggle reverting); PUT = KV get+put.
6. gameconfigs/config-v2 re-stringified ~180KB per request; announcement/challenge/toptoday no/short cache headers in HEAD.

## Patch
- `packages/jwt`: `cachedJwtSecret()` isolate cache 5min TTL, in-flight dedupe, failures not cached. Wired into api/econ/accounts/rooms/match/playersettings/lists/chat/clubs/notify (auth signing untouched).
- `packages/hono-helpers/withCache`: fixed to `caches.default`, GET-only, Authorization bypass unless explicit `publicData`, never stores private/no-store/Set-Cookie, real Cache-Control + `x-cache HIT/MISS`, VITEST bypass. Applied publicData: rooms search30/autocomplete60/hot30/curated300/carousel-rising15/carousel-slug30/base300/recommendations30/bulk-GET30; accounts search15/bulk30/bio30/:id30; discovery sections300; commerce catalog3600; api announcement60/communityboard300; econ defaultunlocked3600/defaultbase3600/adcarousel300/objectives300. Version-dependent bodies (gameconfigs, toptoday, challenge) deliberately NOT URL-cached: private Cache-Control + Vary instead.
- `packages/domain/rooms-db`: hot/recommended/recently-updated/trending parallel D1 (rooms+presence+stats), `new` skips presence/stats; search name terms + community pushed to SQL (`name_lower LIKE`, creator column, LIKE-escaped, memory filter kept); autocomplete SQL-narrowed name/tag candidates in parallel; featured light column projection; hydrate skips duplicate tag query for tag-ranked feeds.
- `apps/api/config`: pre-serialized gameconfigs (3 builds) + config-v2 memo, static Cache-Control middleware, installer-version 60s.
- `apps/econ`: challenge gift-pool ∥ auth, private cache header; toptoday private 300 + Vary.
- `apps/match`: enterRoom reads parallel; destination+left fullness awaited in parallel (correctness for next joiner); visit counter + friend notify via waitUntil (inline under VITEST); notify uses known presence (no re-read); resolveRoomInstance ban∥version∥presence; dorm lock∥presence∥room∥version.
- `apps/playersettings`: write-through isolate cache 30s (GET/PUT/DELETE), merge against cache, `private, no-store` on GET, VITEST bypass.

## Tests
New unit: jwt cached-secret 3/3, hono-helpers withCache 4/4.
Integration: match 122/122, accounts 73/73, discovery 35/35, commerce 10/10, api targeted (config/gameconfigs/announcement/communityboard/versioncheck/installer) 10/10, econ targeted 10 pass + 2 pre-existing failures (updateobjective no-token expects 200, handler 401s at HEAD).
Pre-existing HEAD failures verified vs baseline clone: rooms filtered hot/search/autocomplete/featured/carousel/recommend 4 failed/23 passed IDENTICAL baseline vs patched; playersettings 1 failure (default mask '0' vs test '11'); api full suite 39 failures (outfit defaults, inventions batch, openapi count + timeouts under parallel load) — not in changed routes.
tsc clean: match/playersettings/api/econ/accounts/discovery/commerce; rooms only pre-existing `0024...sql?raw` type error in test.

## Caveats / next
- Not deployed; merge vs dirty/live tree first (live already has some cache headers/feed cache not in HEAD — avoid double-caching, keep x-cache verification).
- Edge cache is per-colo; first open per colo still pays D1. Client cache-first (other lane) still needed for instant repeat opens.
- Secret rotation takes up to 5min to propagate to validators (also a grace window for in-flight tokens).
- Settings isolate cache: another device's change can be stale ≤30s on an isolate that served this player.
- Verify after deploy: `x-cache: HIT` + TTFB on rooms/hot, announcement, catalog; matchmake join timing; settings toggle PUT→GET.
- Clone node_modules symlinked/copied from dirty tree for tests (gitignored); @repo/* resolve to clone.
