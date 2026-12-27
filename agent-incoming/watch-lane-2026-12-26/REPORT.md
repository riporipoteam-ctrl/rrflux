# Lane B — Watch/settings/room loading client patch (2026-12-26)

## State found first (do not redo)
- Local checkouts are stale: `fluxrec/rrflux` dirty on `fix/store-thumbnails-fast`,
  its patch-2026 submodule at Dec 10; `fluxrec/patch-2026-publish` clean at
  Dec 23 v1.1.82 (`836f0f5`).
- **Live main already moved today**: patch-2026 `4893c38` + rrflux `3159532`
  (2026-12-26 11:19–11:20 UTC) shipped v1.1.91 Watch read cache: 30s local
  replay for rooms/lists feeds, profiles, people search, social reads
  (`BudgetTtl` allowlist in `2026Patch/src/RR/Patching/Patches.cpp` L1954–2064,
  on top of the v82 heartbeat/static/image budget cache). All analysis below
  is against `4893c38`, read as plain text via the GitHub connector/raw.
- Settings server path is already read-your-write (v72 hub-first reads, v84
  isolate write-through, KV-first write + ≤250ms hub window + background
  `PlayerSettingsRefresh` push; `server/apps/playersettings/src/playersettings.app.ts`).
  The patch DLL has **zero** settings handling.

## Root causes remaining (proven in code)
1. **No in-flight dedupe in the 2026 client** — stated in-code (Patches.cpp
   L1724: "Generic in-flight GET dedupe … plugin-only; method type has no
   verified offset"). A Watch page firing the same feed 2–3× pays 2–3 round
   trips. Measured live today (single curl each, this VM): rooms/hot 927ms
   total / 686ms TTFB (75KB), ns discovery 589ms, accounts stats 710ms;
   TLS alone ~250ms. Six uncached requests ≈ 4.2s serial-equivalent.
2. **Hard 30s TTL cliff, no stale-while-revalidate** — reopen at 31s pays full
   network even though the server itself serves 60s fresh / 180s stale.
3. **No mutation invalidation** — after favorite/subscribe/settings write, the
   30s replay cache can serve the pre-action feed, so Watch buttons look
   non-realtime until TTL/reopen. This compounds the settings complaint.
4. **No request timeout / slow-route detection** — failover latch needs
   3 failures across ≥2 labels (`ObserveFailover` L1803); a hanging/slow
   Cloudflare route that eventually returns 200 never counts, so Watch
   stalls on it. Only `HTTPRequest.Uri 0x10 / Response 0x70` offsets are
   verified (Offsets.h L158–164) — no method/timeout/body offset exists, so
   a true per-request timeout cannot be set safely yet.
5. **Settings toggle not realtime = push-dependent UI** — toggle → PUT →
   server commits + pushes `PlayerSettingsRefresh` over SignalR → client
   refetches. If the hub socket is dead/stale (incl. after failover latch,
   where the open hub stays on the primary domain, L1789–1793), no push
   arrives and the switch only corrects on Watch reopen. Client has no
   verified `PlayerSettings.Refresh` offset to force a refetch after a
   successful PUT. Room detail (`/rooms/<id>`), match, econ/store and api
   routes are also outside the cache allowlist (detail path likely has a
   PUT verb, so URL-only caching it would be unsafe without a method offset).

## Fix authored (not applied — blocker below)
`patch-2026-watch-lane-b.patch`, one file `Patches.cpp`, four changes:
1. In-flight dedupe for allowlisted read routes only (heartbeat excluded,
   8-waiter cap, fail-open; waiters answered with leader's real response).
2. Stale grace: short-TTL feeds replay up to 180s old, once per 30s/URL,
   then next open refreshes.
3. Mutation invalidation: successful write on rooms/accounts/lists/econ/
   clubs/playersettings (api only for subscribe/favorite) drops short-TTL
   cached feeds; static config/images survive.
4. `[Timing] label status ms waiters` log per Watch/settings request +
   slow-200 (>8s) counts toward failover latch.

## Harness proof (model, run today)
- `harness.py`: 12/12 checks PASS (dedupe, fresh/stale/gap/grace expiry,
  mutation + settings invalidation, static survival, slow-failover).
  Page model (6 requests, 700ms each): before 4200ms/6 net → cold dedupe
  2800ms/4 → warm reopen @20s 0ms/0 → reopen @60s stale 1400ms/2.
- `logic_check.cpp`: new C++ blocks compile clean as C++17 with stubs
  (`g++ -Wall -Wextra`, only unused-stub warnings), decisions match harness.

## Blocker — clean worktree build/test NOT done
Fetching patch-2026 main into the local checkout triggered a system
execution-risk check on the fetched content: I must not check out, build,
test, or run git inside it without the owner's explicit go-ahead. I also
cannot build the Windows/MSVC DLL on this Linux VM regardless. So: no
worktree was created, nothing was applied, committed, or pushed, and no
client screenshot/timing exists yet. Owner/parent decision needed:
approve processing the fetched tree, then apply the patch in a clean
worktree off `4893c38`, build via rrflux `build-windows`, ship as v1.1.92
candidate only after the gate below.

## Proof plan (exact gate)
1. Duo/GitHub VM, real 2026 client, verbose logging on: open each Watch page
   (Home, Profile, Play, Customize, Store, Settings, People, Notifications)
   cold, warm @20s, @60s; screenshot each + collect `[Timing]`/`[Budget]`
   lines into a before(v91)/after table. Pass: warm reopen 0 network feeds,
   page paint ≤2s cold, instant warm.
2. Settings sequence on video/screenshots: tap toggle → state flips in same
   Watch session → close/reopen persists → restart persists. Repeat with
   hub socket killed (block notify host) to prove/disprove push-dependence;
   if it fails there, next step is offset discovery for
   `PlayerSettings.Refresh` (method scan in duo, same technique as
   FriendImport) and a post-PUT forced refresh in Callback.
3. Favorite/subscribe in Watch → leave and return within 30s → state must
   show new value (mutation invalidation), not cached pre-action feed.
4. Cloudflare blocked/slow (throttle rooms+accounts hosts): Watch opens
   from stale cache, `[FAILOVER]` latches after slow/failed streak, pages
   then load from CMO; no blank stall >8s.
5. Regression: login, dorm, room join, chat, radio, store purchase path,
   heartbeat presence; confirm `[Budget] replayed` grows and no held
   request ever hangs (waiters answered or released on leader completion).
