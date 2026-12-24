# v1.1.84 — speed / chat / UI (server) + launcher bump

2026-12-24. Base: origin/main 7a7615b (v1.1.83 released; c25a3d5 Deploy
Workers #333, Build Launcher #609). Tony consulted `--xhigh`: Gemini Helium
and Flash both 503, answered by fallback Flash-Lite — ranking used, every
claim re-verified in code before shipping. No prod/D1 load added; no polling
increase (free-tier budget math in docs/v83-speed-lane-b-watch-chat.md).

## Shipped in 84

1. **Rooms Watch/Play opens serve stale instantly** (`rooms.app.ts`).
   Authed edge-cache entries older than 2s were discarded and rebuilt on the
   request path (D1 before first byte). Now aligned with api: serve the
   cached body immediately, rebuild once in the background. Refresh is
   deduped per cache key per isolate (api got the same dedupe — it had
   none, so a burst of stale opens could stampede). Keys stay auth-scoped
   (Authorization hash), so no cross-user leak. Trade-off, same as api
   since v1.1.80: an authed feed can lag one open behind a like/edit.
2. **Chat send: 2 serial D1 trips -> 1 batch** (`thread-db.ts`,
   `message-db.ts`). `postMessage` was insert, then update
   `latest_message_id`. Now one `db.batch`: insert RETURNING + update
   recomputing `MAX(chat_message_id)` for the thread in the same
   transaction — atomic, monotonic under concurrent posts, no deploy-order
   risk (no trigger/migration).
3. **Settings read-your-write** (`playersettings.app.ts`). KV is eventually
   consistent across colos (~60s); a toggle + immediate re-read (triggered
   by the PlayerSettingsRefresh push) could redraw the old value. Writes
   now stamp a bounded isolate write-through cache (60s TTL, 512 cap);
   same-isolate reads serve it. KV + hub mirror unchanged and still the
   cross-colo convergence path. Bypassed under vitest (tests reset KV).

Launcher bumped 1.1.83 -> 1.1.84 (Cargo.toml/lock only, same as 83) so the
release carries the server deploy trigger paths + a fresh installer build.
No client code change; no forced game re-download implied by this bump.

## Not in 84: winter snow logo activation

83's winter logo is inert by design (`fluxrec-winter-logo-pending.bundle`,
zero md5, size 0, empty embedded b64). Logo-lane extraction (duo #145,
ci/duo-2026 088fa13) was still pending at ship time, and the draft
workflow expects `WINTER_BUNDLE_FILE/WINTER_MD5/WINTER_SIZE/WINTER_B64`
placeholders that do not exist in main.rs — it must be adapted to replace
the pending literals (or main.rs changed in the same commit the workflow
fills, since a bare `WINTER_SIZE` placeholder does not compile). Ship
logo activation as 1.1.85 when extraction lands; do not hold speed fixes.

## Website

flux.sitey.my/download shows no hard-coded launcher version; the Flux site
resolves the newest `ripo-team-launcher-v*` release dynamically (fallback
constant only). No website bump commit needed for 84 — verify the download
button resolves to v1.1.84 after the release publishes.

## Tests (local, borrowed node_modules from lane-b worktree — lock differs)

- chat: 123/123 pass (includes postMessage latest-pointer cases on batch).
- playersettings: 19/19 pass.
- rooms: 132 pass / 19 fail — identical to baseline with the rooms change
  stashed (pre-existing failures under borrowed deps; rooms cache code is
  bypassed under vitest anyway).
- tsc: chat + playersettings clean; rooms/api show only pre-existing
  borrowed-deps `@repo/domain` errors, none in the changed lines.

## Not claimed

No live timing claimed: prod was not hammered (D1 near cap). Instant =
cache/batch trip removal by construction, to be confirmed on the player's
surface after Deploy Workers + release publish.
