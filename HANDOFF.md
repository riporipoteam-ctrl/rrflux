# RRFlux — handoff for the next engineer / AI

Read this first. Keep it current: every session appends to "Log" and edits "Open work".
Repo: github.com/riporipoteam-ctrl/rrflux · default branch `main`.

## What this is
Private Rec Room revival ("Flux Rec"). The 2026 client's room + voice transport is **Tachyon**
(forked Unity Netcode over LiteNetLib). We run our own Tachyon server plus a Cloudflare-Workers
backend that replaces the official web APIs.

## Where everything is
| Path | What |
|---|---|
| `tachyon-server/` | Tachyon room/voice server (.NET 8). **`STATUS.md` = per-version history and evidence (v1…v19)**; `HANDOVER.txt` = older Nov-10 handover; `docs/` = wire-protocol reference |
| `tachyon-server/src/TachyonServer/Program.cs` | session/approval, room ops (RR_JoinRequest 100 → JoinResponse 101, RoomUpdate 102, PlayerUpdate 103, PlayerJoined 104, PlayerLeft 105 (v19), Leave 106), proxied relay, scene-ready gate |
| `tachyon-server/src/TachyonServer/RoomCache.cs` | Photon-style event cache + room props for late joiners (v17) |
| `tachyon-server/src/TachyonServer/PresenceShard.cs` | picks which room instance a player is in (asks match) |
| `tachyon-server/src/TachyonWire/` | protocol library (batches, messages, crypto). `NgoMessages.ServerBuildVersion` = version string printed at startup |
| `server/` | Cloudflare Workers monorepo (pnpm/turbo). `apps/match` = matchmaking + `/relay/tachyon` (where clients are told which Tachyon address to use). See `server/CLAUDE.md` |
| `huggingface-space/fluxrec-relay/` | HF Space `riponoob/fluxrec-relay`: runs Tachyon behind rolling Pinggy UDP tunnels and registers the live address with match |
| `relay-cloud/` | Docker/Fly alternative relay host |
| `game/installer/` | Rust launcher (`setup.exe`), syncs binaries from the HF mirror. UI = raw Win32/GDI: `src/gui_library.rs` (library/store window), `src/gui.rs` (setup + auto-update windows), `src/gui_aa.rs` (GDI+ anti-aliasing helpers). Bump `Cargo.toml` version → push to main publishes `ripo-team-launcher-v<ver>` for the auto-updater |
| `.github/workflows/launcher-ui-screenshots.yml` | visual QA: builds the launcher on Windows and screenshots every page (runs on pushes to `feat/launcher-redesign` / `ui-shot/**`, or dispatch); never publishes |
| `.github/workflows/deploy-tachyon-cloud.yml` | builds linux Tachyon → HF dataset `riponoob/fluxrec-tachyon-linux` → restarts the Space. **Restart kicks everyone out of rooms.** Rollback: dispatch with `rollback=true` |
| `.github/workflows/game-duo-2026.yml` + `.github/duo-2026/` | real two-client test on Windows runners; remote-controlled via branch `ci/duo-ctl` (`p1.txt`/`p2.txt`); output on `ci/duo-2026-out-p1/p2` |
| `.github/workflows/deploy-relay-space.yml` | uploads the Space folder |

## Secrets
Never commit tokens. The Hugging Face token lives in the GitHub repo secret **`HF_TOKEN`**
(used by the deploy workflows). Set/rotate it in GitHub → Settings → Secrets → Actions.

## Status (2026-12-04 16:30 CET) — START HERE
- **2026-12-04 Hark session (branch `fix/voice-roomie-ui-v21`, draft PR):** voice fix (Tachyon v21), profile Subscribe, invention liking, item/thumbnail loading + caching, Roomie AI wired (built into `ai` worker), launcher 1.1.0 icon set + new app icon. NOT merged/deployed yet — needs the user's OK (merge triggers deploy-workers; deploy-tachyon-cloud kicks players). See Log.

- **Live:** Tachyon **v20** (PR #141, main `70fd593`), deployed via `deploy-tachyon-cloud`. Relay Space + Workers deployed. `HF_TOKEN` secret works.
- **Works (proven on real clients in CI):** two players in the public Rec Center see each other (since v18);
  when a player leaves, the other client removes their avatar at once (v20, op 105 `[105][u64 clientId][mask 0]`, duo run 47333003573). Ghost-avatar bug FIXED.
- **Launcher:** redesigned UI shipped as **1.0.99** (PR #142, release `ripo-team-launcher-v1.0.99`, auto-updater picks it up).
- **BROKEN (user-reported 2026-12-04): voice chat does not work in-game.** This is the top priority now.
- All merged PRs: #140, #141, #142. Old PRs #11, #90 still open and unreviewed.

## Open work (in priority order)
1. **Voice chat broken (user report)** — FIX WRITTEN in v21 (ServerRelay 7/8 were being consumed instead of relayed; see STATUS.md v21). Deploy and test with two real players. Older notes:
   - Voice = Dissonance over Tachyon, handled in `tachyon-server/src/TachyonServer/Program.cs`
     (`HandleNamedMessage`, `[voice]` log lines: ClientState is relayed verbatim, VoiceData type 2 / TextData 3 relayed, server-directed control packets consumed).
   - Duo CI runs show both clients join the same Dissonance session id, but **audio can't be verified in CI** (runners have no mic: "No microphone detected; disabling voice capture").
   - First steps: grab live Tachyon logs (HF Space `riponoob/fluxrec-relay`) while two real users talk; check whether `[voice]` VoiceData (type 2) packets arrive and get relayed to the other peer, and whether ClientState shows each player in the same Dissonance room (`rooms=[...]`). Check `RoomPeersMayExchange` / `PresenceShard` isn't filtering voice between peers in the same instance.
   - Read `tachyon-server/docs/` voice docs (`voice-handshake-key-exchange.md`, `voice-instance-routing.md`, `voice-roster-account-id.md`, `voice-stale-playback-on-leave.md`) and STATUS.md voice sections. Verify `VoiceKeyXml` in 2026patch.ini matches the server's `voice-key-public.xml` after each deploy (key is regenerated? check).
   - Possible CI aid: feed a virtual audio device / WAV into the duo runners so one client "speaks", then check the other's Dissonance playback logs.
   - Ask the user for a client log (`Player.log`) from a session where voice failed, and what they see (mic icon? "voice connecting server failed"?).
2. P1 logs `Expect all keys to be strings, but have System.Byte: 252` at player leave — origin unknown (likely a room-prop/event-cache payload with byte keys; look at `RoomCache.cs` and the 102 RoomUpdate sent on leave).
3. Master migration when the master leaves (102 mask 1) — unproven on real clients.
4. 3 pre-existing failing match tests on main (dorm-build / LoginLock / openapi.json).
5. `tachyon-server/selftest/run-selftest.sh` is stale — rebuild or delete.
6. Pinggy free tunnels expire; rolling overlap in place, sessions past several hours untested.
7. Old PRs #11 and #90 — review or close. Branch `ui-shot/before` can be deleted.
8. Launcher: Settings and Welcome pages only got new colours, not new layouts; light theme and auto-update window not screenshotted.

9. **RR Originals:** MakeItToMidnight (20930) loads the MakerRoom scene + its save blob (`cdn/static/room-bundles/2026-10-13/132f000a...`, hash verified OK) but the client crashes/returns to dorm — need the user's `Player.log` from a failed load to see why (suspect missing referenced inventions / UnityAssetId `22555d14-...`). Showdown (23495 seed, 52815862) and MyLittleMonsters (52815871) exist only as metadata (migration 0022 un-hides them if the rows exist in prod D1) — check prod D1 has the rows. RunTheBlock: no room data anywhere in the repo or mirrors; needs its save blob from an archive.
10. **Roomie:** realtime/chat/speak/listen now default to the built-in backend; needs repo secret `HF_TOKEN` pushed to the ai worker (deploy-workers step added) and Workers AI enabled on the account (wrangler `ai` binding added). Vision = `input_image` parts in `conversation.item.create` -> HF Qwen2.5-VL description folded into the turn. Whether the 2026 client sends `input_image` at all is unverified.
11. Gift "failed to load item": cdn avatar bundles now fetched whole, 20 s timeout, edge-cached (was 1 s, uncached). If some still fail, the item's bundle is missing upstream too — log the 404 keys.

## How to work here (rules from the user)
- Update this file (Status, Open work, Log) and `tachyon-server/STATUS.md` after every step, then push.
- Ask the user before merging to main or running `deploy-tachyon-cloud` (restarts the relay, kicks players).
- Never commit or paste the HF token. Use absolute dates.
- Tools: .NET 8 SDK (`dotnet-install.sh`), build `tachyon-server/src/TachyonServer/TachyonServer.csproj`.
  Match tests: `cd server && pnpm install --frozen-lockfile && cd apps/match && npx vitest run`.
- Real two-client test: dispatch `game-duo-2026.yml`, drive via branch `ci/duo-ctl` (`p1.txt`/`p2.txt`, verbs incl. `quit:`), read `ci/duo-2026-out-p1/p2` + `ctl-status.txt`.

## UI port plan (2026 client) — written 2026-12-04 19:55 CET by Hark

### Key fact
Players run ONLY the 2026 client (build 20260323.14). The launcher never starts the 2023/BepInEx client (launcher.rs, since v0.3.1). In-game client changes therefore go in submodule `game/patch-2026` (native C++, MinHook on hand-found RVAs in `2026Patch/src/RR/Methods.h`, field offsets in `RR/Offsets.h`, hooks in `RR/Patching/Patches.cpp`). Its build ships inside the launcher (`build-recflare-installer.yml` builds `2026patch.dll` and embeds it). `game/plugin-src` (BepInEx) is dead for players.

### Done on 2026-12-04 (all merged in #147, 20352de; Deploy Workers 47400351170)
- Server: clubs `/subscription/details/:accountId` returns clubId=accountId + isSubscribed; `/subscription/mine/member` lists `{AccountId,ClubId,SubscriberCount}` per creator the caller subscribes to (drives Subscribe/Unsubscribe state). Verify in game.
- CDN: `server/apps/cdn/static/config/AvatarEffectConfig_v3.json` (empty lists). Log proved the client 404'd on `/config/Prod/AvatarEffectConfig_v3.json` (AvatarEffectConfigService); suspected cause of empty Maker Pen/effects panels. Verify in game.
- AI: Roomie chat falls back to Workers AI `@cf/meta/llama-3.1-8b-instruct` when HF fails/unset.
- Econ: Flux Rec Plus rename, price 10,000 tokens, 6,500 on UTC Saturdays (`PLUS_WEEKLY_DISCOUNT=0` disables).
- patch-2026 branch `endpoint-inventory` (72e63ad, submodule pointer on main): logs `[Endpoint] <status> <host/path>` once per distinct call (digits masked) to `FluxRec_2026patch.log`. Use it to name the unidentified failures: last duo run (47388731832) had 5x `Malformed Response '{}'`, 2x `'[]'`, 6x HTTP 404 with no URL in Player.log. NOTE: merge that branch into patch-2026 `main` too.
- Plugin (2023 only, no player effect): FluxThemes.cs, OwnerTools.cs, FluxUi.cs, HomeLogoPatch fix, UiDiscoveryRetry 6-slot fix. Useful only as a design reference for the native port.

### Still open (user's asks)
1. Maker Pen UI: config/palette panels empty, other Maker Pen UI bugs. First re-run duo after deploy and read `[Endpoint]` lines for maker pen / circuits / palette / config calls returning 404 or `{}`/`[]`; add server stubs with the correct DTO shape (DTO shapes: github.com/VT-0xFF/RecRoomApiInfo `ApiOut/2026-05-12_18-46-14/dtos.cs`).
2. Quit Game button does nothing. Unknown cause. Check `FluxRec_2026patch.log` for `[Exit]` lines after pressing Quit; `Session::FatalQuit` hook (0x2056EE0) only logs. Check match `/player/logout` answers fast.
3. Subscribe: verify flips to Unsubscribe + subscriber count after deploy.
4. Themes (Settings > Visuals > Themes: Default, Light, Dark, Flux Rec blue, Animated, + more; recolor Watch UI, background, text, icons, Maker Pen UI, in-world buttons; keep text readable; no lag; saved to account via `PUT /playersettings` key `FluxTheme`). Native port needed.
5. Dev Only tab tools only for @Ripo6000 and @FluxRec (fly, troll menu, give tokens/boosts, user list with search + actions). Server side is DONE (`/api/admin/v1/whoami`, `/api/admin/v1/boosts/grant`, admin routes accept owner player tokens). Client UI needs native port.
6. Flux Rec transparent logo top-middle on Home (asset `game/installer/assets/fluxrec-logo-transparent-v2.png`). Native port.
7. Flux Rec Plus Watch page redesign + Buy button paid in tokens only (econ side done; audit `econ`/`commerce` for any real-money path).
8. Restore RR Originals after UI work: revert `rooms/0026_hide_broken_rro.sql` (MakeItToMidnight 20930, Showdown 52815862, MyLittleMonsters 52815871) if their builds are found.

### How to do the native UI port
- Needs RVAs for UI classes/methods in 20260323.14 (obfuscated names). The patch author keeps a "saved supported-client runtime dump" (AGENTS.md mentions it) — it is NOT in this repo. Get it, or produce one with Il2CppDumper/Cpp2IL against `GameAssembly.dll` + `global-metadata.dat` from the installed client (CI cache in game-duo-2026 `fetch-client` job has the client archive).
- Find: TMPro.TMP_Text.set_text / set_color, UnityEngine.UI.Graphic.set_color, Settings tab/card builder (the "Graphics Quality" card), Watch home screen controller (for the logo), RecNet player-settings calls. Add RVAs to Methods.h, hook in Patches.cpp (pattern: `Hook(rva, callback, &original, name)`), allocate managed strings with existing `stringNew`/`objectNew`.
- Simplest first win: theme by hooking `Graphic.set_color` / TMP color setter and remapping the default orange to the theme palette (cheap, global, no layout work). Persist via playersettings `FluxTheme`.
- Build/test: push patch-2026 branch, bump submodule on an rrflux branch, run `build-recflare-installer.yml`, then `game-duo-2026.yml` with `launcher_tag` = the new release; steer with `ci/duo-ctl` `p1.txt` (verbs: shot, key, tap, click x,y, look, wait, quit). Results: run artifacts `duo2026-p1/p2` (shots/, logs/FluxRec_Diagnostics_Player.log, logs/FluxRec_2026patch.log). The ci/duo-2026-out-* branches were NOT updated by the workflow_dispatch run; use artifacts.
- The set-8 control script (Maker Pen shots) did not execute in run 47388731832 (only rc_* shots); check how runscript picks up `p1.txt` (set number / ctl-status.txt) before relying on it.

### Rules from the user
No subagents/background tasks, no polling, conserve usage, be brief. Ask before merging to main or running `deploy-tachyon-cloud`. Never commit or use the HF token pasted in chat (repo secret `HF_TOKEN` exists; user should rotate it). Update this file + `tachyon-server/STATUS.md` after each step, absolute dates.

## Log
- 2026-12-04 20:15 CET (Hark) — Dump run 47404578033 FAILED by design of the client: on-disk `RecRoom_Data/il2cpp_data/Metadata/global-metadata.dat` is a 52 MB filler of 0x52 bytes (50 KB compressed); real metadata is only in memory at runtime, and GameAssembly prologues are stolen too. Static Il2CppDumper/Cpp2IL can't work. Options: (a) the patch author's saved runtime dump (AGENTS.md), (b) dump process memory in the duo runner after load (scan for metadata magic AF 1B B1 FA + dump GameAssembly image), then Il2CppDumper on the memory dump. User wants: game's own UI style (not custom-drawn), no lag, published + tested in game.
- 2026-12-04 20:10 CET (Hark) — patch-2026 `main` fast-forwarded to `endpoint-inventory` (72e63ad), user OK'd. Native UI port started: branch `ci/dump-2026` adds `dump-2026-client.yml` (restores cache `client-zip-20260323.14`, runs Il2CppDumper v6.7.46, artifact `dump-20260323.14`). Next: from dump.cs take RVAs for `UnityEngine.UI.Graphic.set_color` / `TMPro.TMP_Text.set_color` → Methods.h, theme hook in Patches.cpp remapping default orange to the theme palette, persisted via playersettings `FluxTheme`. If metadata is encrypted, the dumper fails and the metadata must be decrypted from memory (Il2CppDumper-style runtime dump) instead.
- 2026-12-04 20:05 CET (Hark) — Confirmed Deploy Workers 47400351170 + launcher build 47400351609 (release `ripo-team-launcher-v1.1.3`, includes patch-2026 `endpoint-inventory` logging) both succeeded. Root cause of set 8 never running: the ctl loop hashes `p1.txt` on `ci/duo-ctl` at ctl-ready as its baseline and only runs on a *change*, so a script pushed before the run starts is skipped. Workaround: branch `ci/maker-pen-endpoints-20261204` inlines the Maker Pen steps into `.github/duo-2026/p1.txt`; dispatched game-duo-2026 run **47404223530** (launcher v1.1.3, ctl_minutes 2). Next: read its artifacts `duo2026-p1/p2` → `logs/*2026patch.log` `[Endpoint]` lines (404 / `{}` / `[]`), stub those routes with DTO shapes from RecRoomApiInfo `dtos.cs`. Still to do: merge patch-2026 `endpoint-inventory` into patch-2026 `main` (ask user).
- 2026-12-04 19:42 CET (Hark) — PR #147 merged to main (20352de) with the user's go; Deploy Workers 47400351170 + launcher build 47400351609 started (launcher includes patch-2026 endpoint logging). Next: native UI port (themes, Dev Only, logo, Plus page) in patch-2026 needs RVAs for UI classes from a 20260323.14 GameAssembly dump; not started.
- 2026-12-04 19:35 CET (Hark) — duo run 47388731832 (artifacts, not the out branch): confirmed `AvatarEffectConfigService Failed to load from CDN /config/Prod/AvatarEffectConfig_v3.json` 404 (stub added on this branch, live after deploy) + 5 unnamed `Malformed Response '{}'`, 2x `'[]'`, 6x 404. The set-8 ctl script (Maker Pen shots m0..m6) did NOT run. patch-2026 branch `endpoint-inventory` (72e63ad) logs each distinct `[Endpoint] status host/path` once (digits masked) so the next run names every failing call; submodule bumped here, needs an installer build to test.
- 2026-12-04 19:35 CET (Hark) — **IMPORTANT:** the launcher only runs the 2026 client (`2026patch.dll`, native C++ submodule `game/patch-2026`, hand offsets); the BepInEx plugin (`game/plugin-src`) is for the 2023 client, which is never launched. So the plugin Themes/Owner Tools/logo work does NOT reach players; it must be ported to patch-2026. Server fixes pushed (apply to the 2026 client): clubs `/subscription/details/:id` now returns clubId=accountId + isSubscribed, `/subscription/mine/member` lists `{AccountId,ClubId,SubscriberCount}` for the caller's subscriptions; cdn `config/AvatarEffectConfig_v3.json` stub; Roomie chat falls back to Workers AI llama-3.1-8b. Unverified: quit button, Maker Pen config/palette panels (need a 2026 Player.log from game-duo-2026 with Maker Pen opened).
- 2026-12-04 19:10 CET (Hark) — PR #147 branch: **root cause of missing home logo**: UiDiscoveryRetry `_settled` had 5 slots but ticked index 5 (LowEnd) -> IndexOutOfRange every tick, so HomeLogo/HomeLabels never ran. Fixed (6 slots). Added `FluxUi.cs` (clone the game's Graphics Quality card as a template, BestHTTP helper, captures api/playersettings hosts), `FluxThemes.cs` (Settings > Visuals > Themes: Default/Light/Dark/Flux Rec/Animated/Purple/Green/Pink; role-based recolour of all uGUI/TMP graphics every 0.75 s; saved to account via playersettings key `FluxTheme`), `OwnerTools.cs` (Dev Only cards: Fly, tokens, boosts, A-Z player search, online list, rank/tokens/boosts/gift/timeout/ban/unban/voice ban). DeveloperPatch now returns IsDeveloper only for owners. Home logo = embedded transparent PNG (`Resources/fluxrec-logo.rgba`), top-middle. Server: admin API accepts owner player token (usernames ripo6000/fluxrec) besides X-Admin-Key; new `/api/admin/v1/whoami`, `/api/admin/v1/boosts/grant`. CI: build-plugin builds/pushes the dispatched branch; game-flow-explore uses the branch plugin. build-plugin run 47386333629. Unverified in game yet; workers need deploy after merge for owner tools.
- 2026-12-04 18:10 CET (Hark) — same branch: **Flux Rec Plus** rename (was "Flux Rec +"/"Flux Rec+"), price 10,000 tokens with weekly Saturday-UTC discount to **6,500** (econ `plusPriceTokens` default now 10000; `PLUS_WEEKLY_DISCOUNT=0` disables the discount, tests pin it); plugin PlusBuyDialog/PlusPricePatch fallbacks 3,500 -> 6,500. User-requested next (needs in-game runtime logs to do safely — `HomeLogoPatch` exists but no logo shows in the 2026 Watch home screenshot, so it isn't finding its target there): Visuals > Themes (colour themes incl. animated, light/dark, default orange, Flux Rec blue, saved to account) recolouring Watch/Maker Pen/world UI with the game's own buttons; Flux Rec transparent logo top-middle on Home; Dev Only admin tools (fly, give tokens/boosts/items, user list + search, mod rank, ban/timeout/voice ban) visible only to @Ripo6000 and @FluxRec; Flux Rec Plus page redesign with token Buy button; Roomie wiring.
- 2026-12-04 17:45 CET (Hark) — Branch `fix/client-gaps-ui-launcher-113` (draft PR): diffed the May-2026 client's RecNet endpoint list (github.com/VT-0xFF/RecRoomApiInfo, `ApiOut/2026-05-12_18-46-14/api_endpoints.txt` + `api_request_shapes.txt`, which carry each call's response DTO) against our api/econ routes. ~150 client calls had no route and got the JSON 404 envelope = the "Malformed Response" behind empty panels / dead buttons. Added: **api** `inventions/v2/cheer|unpublish|accessibility|updateprice` (the in-game like button uses v2/cheer, not v1), `inventions/v1/specialTags|versions`, `images/v6/:imageId`, `routes/client-gaps.ts` (freegiftbutton, cohortnux, musicpromotion, room/club/screenshare reports, externalfriendinvite referrers, playerevents/v1/clubs). **econ**: lockeditems, PS5 plus flag, timeLimitedEvents, roomkeys owns/purchased, roomconsumable isOwned, roomcurrencies getBalance, playeritems is*owned (gift checks). **cdn**: `/config/:env/:name` (client asks `/config/Prod/...`). **launcher 1.1.3**: Settings cards get accent strip + icon-badge headers. Not typechecked locally (pnpm install too slow in sandbox) — let CI decide. Next: use the same diff for the remaining gaps (customAvatarItems/v1/me, images/v1/listsaved, relationships/v2/updateVoiceVolume, makerai/freetrialconfig, keepsakes, progressionEvents) once their DTO shapes are read from `dtos.cs`; then RR Originals builds (user now wants MITM/Showdown/RunTheBlock/MyLittleMonsters back IF their builds can be found — look in the game files' addressables for the RRO scenes).
- 2026-12-04 17:07 CET — PR #145 (96fcb58): Tachyon v22 live (cached room state sent to still-loading joiner; fixes 2nd player stuck loading in public rooms), rooms/0025 nulls dangling UnityAssetId on MITM/Showdown. Then per user: rooms/0026 hides MakeItToMidnight/Showdown/MyLittleMonsters from RRO/Play; fluxrec.ico restored (R-star logo is launcher-only); launcher 1.1.2 star-cut nav icons; ACCOUNT_ROOM_REDIRECTS cleared. Open: Maker Pen / other empty UI panels need a Player.log from the user reproducing them (client errors there are "Malformed Response '{}'/'[]'" from RecNet calls, plus CDN /config/Prod/AvatarEffectConfig_v3.json 404).
- 2026-12-04 (Hark): v19 leave notification (ghost avatar) in `Program.cs`, DisconnectTimeout 15 s,
  STATUS.md v19 section, this HANDOFF.md. Pushed to PR #140 branch.

- 2026-12-04 13:20 CET — PR #140 merged (0d0bc65) and deployed (v19 live). Duo test 47327435409: both players in ^RecCenter 1000013; P2 killed → P1 threw in PlayerLeftData (op 105 proven = PlayerLeft, body too short), ghost stayed. v20 adds the mask byte (branch fix/v20-playerleft-mask). Added `quit` verb to .github/duo-2026/runscript.ps1. Next: merge+deploy v20, rerun leave test. Voice audio untestable in CI (no mic).
- 2026-12-04 13:50 CET — v20 merged (#141) + deployed; leave test passed (run 47333003573): P2 quits → P1's copy of P2 disappears. Ghost-avatar bug FIXED. Open: 'Expect all keys to be strings, Byte 252' error on leave; voice audio untested (CI has no mic).
- 2026-12-04 14:00 CET (Hark) — Launcher UI redesign shipped as **1.0.99** (PR #142, release `ripo-team-launcher-v1.0.99`). Dark night palette + Ripo sky-blue accent, GDI+ anti-aliased cards/buttons/scrims (`src/gui_aa.rs`, GDI fallback), full-height nav rail with status card, full-bleed Store/Library hero with big Play button, new progress view; setup/update windows dark too. Visual-only: flags, updater, install/launch logic untouched. Screenshot workflow `launcher-ui-screenshots.yml` added. Local Windows type-check trick: `cargo check --target x86_64-pc-windows-gnu` with zig as C compiler/linker.
- 2026-12-04 15:20 CET (Hark) — Handoff refresh for the next AI (user switching accounts). User reports **voice chat does not work**; made it Open work #1 with leads. Everything else above is merged and deployed.
- 2026-12-04 16:30 CET (Hark) — Branch `fix/voice-roomie-ui-v21`:
  - **Tachyon v21 voice fix**: relay Dissonance ServerRelayReliable/Unreliable (types 7/8) to their destinations (were consumed → total silence). STATUS.md v21.
  - **clubs**: real `POST/DELETE /subscription/:id` (profile Subscribe button), `/subscription/my/subscriptions|subscribers`, `/subscription/top/creators(+/count)`, real subscriber counts — shares `player_subscription` with api.
  - **api**: `/api/inventions/v1/cheer` accepts JSON or form bodies and string/number Cheer (strict JSON-bool 400'd in-game likes).
  - **cdn**: canonical avatar bundles fetched whole with 20 s timeout + edge cache, ranges answered locally (was 1 s timeout → "failed to load item", missing backpack items). **img**: canonical thumbnails edge-cached + 1 h miss cache, 5 s timeout (slow photos/thumbnails).
  - **ai (Roomie)**: `roomie-builtin.ts` serves chat (HF router), STT (HF Whisper → Workers AI fallback), TTS (Workers AI Deepgram Aura "angus", PCM16 24 kHz), vision (HF Qwen2.5-VL) in-process; token falls back to HF_TOKEN. HF Docker Space was refused (402: PRO required); Space code kept in `huggingface-space/roomie-ai` as optional.
  - **launcher 1.1.0**: new anti-aliased filled nav icon set, new app icon (`assets/ripo-team.ico`, logo png), build.rs icon path fixed (exe was shipping without an icon).
  - Tests: ai 64/64, clubs 33/33, cdn 33/33, img 39/39, api 346/349 (3 failures pre-existing on main).
