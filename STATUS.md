# Flux Rec — STATUS

## v1.1.91 (2026-12-26) — Watch read cache in the client patch (shipped)
- patch-2026 `3af009df`: local 30s replay for rooms list reads (/rooms/hot, base,
  search, recommendations, curated_playlists, carousel, bulk, visitedby/
  favoritedby/ ownedby/ createdby/ contributedby) and lists
  (/algorithmiclists/, /curatedlists/bulk).
- patch-2026 `4893c381`: same 30s replay for accounts worker read-only routes —
  /account/search, /account/<id>, /account/<id>/bio, /account/bulk (query form),
  /fluxsocial/stats|rooms|photos|me|status|creators/public|profile/public/*,
  /emojiConfig/whitelistedEmojis.
- Launcher bumped 1.1.90 -> 1.1.91 so installs get the new 2026patch.dll.
  Status: shipped in client patch, NOT play-tested on Windows in this session.

## v1.1.90 (2026-12-25) — mid-session failover armed from launcher
- Duo v2 root cause: launch-time routing only. Cloudflare was healthy
  at launch, discovery handed the client CF service hosts, and when CF
  was blocked mid-session nothing rerouted (RecNet session died).
- Launcher: a Cloudflare route now writes `FailoverHost=<CMO host>` +
  `MidSessionFailover=true` into 2026patch.ini (`GameNsRoute.failover_host`,
  `cf_game_route_with_failover`); the native patch-2026 latch does the
  mid-session rewrite. CMO route / CMO disabled-invalid / dev overlay
  write empty host + `MidSessionFailover=false` (one rollback switch:
  `FLUXREC_CMO_API_BASE=off`). A CMO that answered discovery with an
  invalid document is not armed as latch target. Install/repair/AV-repair
  rewrites arm from the resolved primary so they cannot strip the host.
- Ships only with the patch-2026 mid-session failover DLL embedded
  (submodule bump first); launcher ini alone does nothing on the old DLL.
- Proof owed: duo v3 drill (13-host CF block mid-session) — [FAILOVER]
  log line, subscribe write + cold read on CMO during block with zero
  CF hits, session alive, convergence after unblock. Until then
  failover is code-only, NOT proven.

## v1.1.89 (2026-12-25) — winter logo + accounts failover regression
- Root cause logo: v1.1.86 snapshot (915a165) reverted WINTER_LOGO_* to
  placeholders; published v1.1.88 still shipped them, so the winter step
  silently skipped and the Rec Room snow logo showed. Asset was correct
  all along (bundle 6f30dd6f..., md5 9db7645..., 1,237,493 bytes).
  Consts restored + regression test matching the embedded asset.
- Branding marker `.fluxrec_branding_ok` is now revision-stamped
  (winter md5); the legacy unversioned "1" written by v86-v88 no longer
  suppresses branding, so existing installs reapply once on next PLAY.
- Root cause accounts: failover probed only ns discovery GET /, which is
  static/memoized/no-D1 and stayed 200 while the D1 cap 5xxed accounts.
  CF probe now also does one live accounts read
  (GET /account/bulk?id=1, Cache-Control: no-cache, 1 D1 row/launch);
  5xx/unreachable -> CMO health+discovery as before. Library PLAY and
  --updated now also choose the route (previously Cloudflare-only ini).
- Proof owed: in-client screenshot of blue snow Flux logo + accounts
  loading on v1.1.89; CMO route under a real CF/D1 outage unproven.

## v1.1.88 (2026-12-24) — v88 integration
- Launcher version bumped 1.1.87 -> 1.1.88 (game/installer Cargo.toml/lock).
- Integrated: lane1 UI instant cache, lane2 HolidayMarket thumbnail
  (migration 0031), lane3 snow market (migration renumbered to 0032,
  ImportRooms merged with both thumbnail + snow subrooms), lane5 realtime
  sync. Lane4 radio instant applied in patch-2026 + gitlink bump.
- Lane6 Android: BLOCKED, not merged, cross-play not proven, no download.
  Needs: actual APK + build method, phone/Android + logcat.
- Proof still owed by owner in game: duo join screenshot, realtime client
  pass, radio switch, UI second-open instant. See HANDOFF.md v88 section.

## CI status after merge b258ca5 (2026-12-24 ~20:40 CET)
- Deploy Workers #336 FAILED (1m5s), Build Ripo Team Launcher #618 FAILED
  (1m18s). Latest release is still ripo-team-launcher-v1.1.87, so
  flux.sitey.my still serves 1.1.87. v1.1.88 is merged but NOT published.
- Local checks: all worker bundles build (esbuild), migration chain
  idempotent, holiday/notify/playersettings tests pass. CI logs need a
  signed-in browser to read; first error lines decide the fix.

## CI fix 2026-12-24 ~21:20 CET — v1.1.88 launcher published
- Root cause Build Launcher #618: Radio.inc call to
  MaybePreExtractFirstParts() at line 970, forward declaration was at
  line 978 (after the call) -> MSVC C3861. Fixed in patch-2026 facdc1c
  (declaration moved before ScanLocalRadioFiles, line 952; definition
  unchanged at 1113). rrflux gitlink bumped via PR #239 (cc3e243);
  gitlink-only merge did not match the launcher workflow paths filter,
  so 791e801 (installer Cargo.toml comment) retriggered it.
- Release ripo-team-launcher-v1.1.88 published 2026-12-24 20:20:46Z,
  FluxRec-Setup.exe 23,252,480 bytes + SHA256SUMS.txt. Build Launcher
  green (release publishes only on success).
- Deploy Workers / rooms migration: NOT rerun (D1 free daily row-read
  limit exceeded; auth+accounts already deployed). Migrations
  0031/0032 are data-only idempotent UPDATE/INSERTs, no schema change,
  rooms code does not depend on them. RERUN AFTER 01:00 CET reset:
  Actions -> Deploy Workers -> Run workflow, workers=rooms (only),
  target=workers-dev. That runs `pnpm run migrate && deploy` for rooms
  alone, minimal quota. Verify RecHolidayMarket thumbnail/snow subroom
  after. Do not rerun full worker set.

## Lane C holiday JOIN check 2026-12-25 ~12:15 CET — dispatch correction
- Live evidence (minimal checks): CF `GET rooms.ripo-ripoteam.workers.dev/rooms/47`
  = 200 in ~0.7s, complete detail shape (Accessibility 1, PublishState 0,
  MaxPlayers 12, SubRooms [5200 Home, RecCenter scene], Tags [rro]).
  Blank detail / no JOIN on Dec 24 was slow client detail load + blown CF
  quota (duo Bowling: title ~135s, JOIN ~175s), NOT missing JOIN fields.
- Migrations 0031/0032 are still NOT applied on CF: ImageName is still
  `RecCenter.jpg`, old description, single Home subroom, rro tag only.
- CORRECTION to the rooms-only rerun above: img worker is also stale —
  `img.ripo-ripoteam.workers.dev/RecHolidayMarket.jpg?width=512` returns a
  67-byte PNG placeholder (RecCenter.jpg returns a real 34KB JPEG).
  Rooms-only would point ImageName at that placeholder. Dispatch instead:
  Actions -> Deploy Workers -> Run workflow (branch main),
  workers=`img,rooms`, target=`workers-dev`. Img first so the holiday
  thumbnail is live before rooms migration 0031 references it; rooms
  deploy runs `pnpm run migrate && deploy` applying 0031+0032.
- CMO still has no room 47 (`vm-server.madebycmo.com/rooms/47` = 404,
  absent from `/fluxsocial/rooms/public`, 47 rooms). Lane D 1d3555c
  root-caused it (replication triggers on wrong table names, api
  migration 0033) — that fix needs the api worker deploy + CMO
  vm-server deploy/backfill, separate from the img,rooms dispatch.
- After dispatch verify: CF /rooms/47 ImageName=RecHolidayMarket.jpg,
  SubRooms 5200 HolidayMarket (MakerRoom a75f7547 + snow save) + 5201
  RecCenter, tags winter/holiday/hangout/rro; thumbnail is a real JPEG
  (not 67-byte PNG); then duo proof per
  docs/v88-holiday-market-duo-proof.md (detail wait 90s+120s before
  judging blank/no-JOIN).
