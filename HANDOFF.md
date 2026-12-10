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

## THEMES + DEV ONLY: OPEN BUGS AND HOW-TO (written 2026-12-05 10:45 CET for the next AI)

### User report (2026-12-05, live build from PR #149, main 2209bcb)
1. Buttons look broken/ugly after a theme is applied.
2. Dark mode: texts are NOT visible (labels, button text).
3. Home menu backgrounds/panels must turn dark in Dark (and tinted in other themes). Right now themes only recolour thin lines/accents, not buttons or backgrounds.
4. The game CRASHES when picking some themes.
5. Dev Only shows nothing (no Owner Tools / Players online / Player Actions cards).
Rules still apply: reuse the game's own uGUI/TMP (recolour existing graphics via color setters), no custom-drawn UI, no per-frame scans, no lag. Test with game-duo-2026 before shipping. Ask the user before merging to main.

### Where everything is
- Native patch = submodule `game/patch-2026` (its own repo). Branch with the work: `feat/themes-native` (head 75b728c, already pointed to by main).
- `game/patch-2026/2026Patch/src/RR/Patching/Themes.inc`: all theme code (namespace `Themes`). Included from `Patches.cpp` line ~124.
  - `Patches.cpp` ~1221 `Themes::ResolveApi()` (startup), ~847 `Themes::Start()` (main thread after IL2CPP is up), ~874 `Themes::DevOnly::Capture(request,url)` (inside the HTTP Send hook; grabs the Authorization header + API base).
- `game/patch-2026/2026Patch/src/RR/Patching/DevOnly.inc`: Dev Only (namespace `Themes::DevOnly`), included from Themes.inc.
- `game/patch-2026/2026Patch/src/RR/Methods.h`: RVAs + `Unity::ApiMethodIsGeneric=120`, `ApiMethodParamCount=108`.
- il2cpp API slot map: project file `il2cpp-api-slots-20260323.14.json` (Api(n) = UnityPlayer ApiTable slot n). Key: domain_get 19, assembly_get_image 15, class_from_name 104, class_get_field_from_name 86, field_get_offset 63, runtime_invoke 125, class_get_type 89, type_get_object 116, class_get_methods 124, method_get_name 110, object_get_class 132, string_new 176, class_get_name 112, class_get_namespace 113.
- Server gate for Dev Only: `server/apps/api/src/routes/admin.ts` (`OWNER_USERNAMES` = Ripo6000, FluxRec; `GET /api/admin/v1/whoami` must return 200).
- Theme save file: `%LOCALAPPDATA%\FluxRec\theme.txt` (theme name). Log: `2026patch.log` next to the game / in duo artifacts `logs/FluxRec_2026patch.log`.

### IMPORTANT runtime facts (learned the hard way)
- This client's IL2CPP structs are NOT stock. `MethodInfo` code pointer is slot 11 (found at runtime by `FindCodeSlot`). `Il2CppClass` name/namespace must come from API 112/113 (not klass+0x10/+0x18). Field offsets via API 63. Never read struct offsets directly; always use the API table.
- Il2CppString (len @0x10, chars @0x14) and Il2CppArray (len @0x18, data @0x20) layouts DO work.
- All game calls go through `Call(methodInfo, obj, {args})` = il2cpp_runtime_invoke; value-type args are passed as pointers (`&color`, `&boolVar`).

### How Themes works (Themes.inc map, line numbers approx.)
- 160-211 colour math: `IsAccent` (orange hue), `Map(c, sprited, accentOnly)` = THE place that decides each theme's colours. `current` index: 0 Default, 1 Light, 2 Dark, 3 Flux Rec, 4 Animated, 5 Purple, 6 Green, 7 Pink (`Names[]`, `AccentHue()`).
- 243-282 `Skip` (RawImage skipped), `Sprited`, `ApplyTo(g,isTmp)` (one graphic), `RecolorAll()` (FindObjectsOfType<Graphic> once, on pick only).
- 287-430 Settings card: `SourceCard` clones the "Graphics Quality" card, `CloneOptionCard`, `StripGameBehaviours`, `MakeClickable`, `BuildCard` (title "Themes", options named `FluxOpt T <i>`), `RefreshSelection`.
- 432-472 hooks: `GraphicOnEnable`, `TmpOnEnable` (recolour newly shown UI), `SetColor` (accent-only remap of game's runtime writes), 474 `ButtonPress` (routes `FluxOpt*` clicks: tag T = theme, other tags = DevOnly::Click), 498 `PerformUpdate` (per-frame pump: build card, DevOnly::Pump, apply pending pick).
- 526-640 setup: `ResolveApi`, `InGameCode`/`FindCodeSlot`/`HookMethod`, `Start` (resolves classes/methods/fields by name, then installs 5 hooks).

### Root causes I believe (verify each)
- B2 text invisible in Dark: `Map` treats any light low-saturation colour as "surface" and darkens it. White button/label TEXT (TMP) is light, so it gets darkened onto dark backgrounds. FIX: in `Map`, when called for TMP (pass an `isText` flag from ApplyTo/TmpOnEnable), never use the surface rule; text: dark ink -> near-white (v 0.92), light text -> keep light; only accent hue remap.
- B3 backgrounds/buttons not changing: most Rec Room panels/buttons are white-tinted SPRITES (Image with sprite, colour ~white). `Map` returns them unchanged (`if (sprited && s<0.03 && v>0.97) return c;`) to protect icons. FIX: distinguish backgrounds from icons: Image.type == Sliced/Tiled (9-slice panels and buttons) -> tint (Dark: ~#1E2128 surface, button ~#2B2F38; other themes: light tint of accent hue); Image.type == Simple with small rect (icons) -> leave alone or recolour to text colour. Read `Image.get_type` via `Method(cImage,"get_type",0)` and rect size via `RectTransform.get_rect`. Resolve once in Start; still event-driven (OnEnable + pick), no per-frame scans.
- B1 buttons ugly: same as B3 plus `SetColor` hook remaps the game's hover/press colours (Button ColorBlock tints multiply the graphic colour). Prefer leaving ColorBlock alone; set the graphic's base colour only. Also `RefreshSelection` paints the first non-text graphic of each option: may hit the wrong child; target the option's checkmark/selected graphic by name (inspect the cloned "Graphics Quality" option hierarchy and log child names once).
- B4 crash on pick: the pick runs `RecolorAll` in `PerformUpdate` over every Graphic and calls set_color/runtime_invoke on each. Suspects: (a) objects destroyed during the pass (check `Alive()` before each call), (b) `tracked` map holding dead pointers (clear on scene change / check Alive), (c) runtime_invoke exception not caught (Call ignores `exc`, but a native AV inside GameAssembly will crash; `__try` only wraps the whole pick). Add per-graphic `__try` + `Alive()` + log index; reproduce in duo by writing a different theme into theme.txt each run (duo seeds P1 "Flux Rec", P2 "Dark"; change in `.github/workflows/game-duo-2026.yml` seed step) and by remote-clicking an option.
- B5 Dev Only empty: it only builds when (1) a TMP label "FPS Monitor" is enabled (Settings > Visuals must be opened), (2) `authHeader` was captured in the Send hook, (3) whoami returns 200 for the signed-in user (only Ripo6000/FluxRec). Check `2026patch.log` for `[Owner]` lines. Likely: no `[Owner]` lines at all = label text differs in 2026 client (search the live label text) or `ClassNs`/struct bug (now fixed by API 112/113) prevented the clone; or Capture never matched (log the URL it sees). Also `SourceCard` for Dev Only needs the Visuals page loaded once.

### Step-by-step: change, build, test, ship
1. `cd game/patch-2026 && git checkout feat/themes-native`, edit Themes.inc / DevOnly.inc, commit, push to the patch repo.
2. In rrflux, on a branch (e.g. `feat/themes-2026-v2` off main): `cd game/patch-2026 && git checkout <new sha>`, back in root, bump the trigger comment in `.github/workflows/build-recflare-installer.yml` (`# v0.2.NNN trigger`, last used v0.2.100); a gitlink-only commit does NOT trigger the build. Commit + push.
3. Wait for "Build Ripo Team Launcher" on that branch (~4 min). Note run id R.
4. Dispatch `game-duo-2026.yml` on the branch with inputs `launcher_tag=run:R`, `ctl_minutes=1` (~20 min total). Artifacts `duo2026-p1`/`duo2026-p2` contain `logs/FluxRec_2026patch.log` and `shots/*.png` (download: GET api.github.com/repos/riporipoteam-ctrl/rrflux/actions/artifacts/<id>/zip with GitHub credentials). To open Settings/click in the duo, put an inline script into `.github/duo-2026/p1.txt` on the branch AFTER ctl-ready (the ctl loop runs only on a p1.txt change).
5. grep log for `[Theme]` (expect `MethodInfo code slot=11`, `ready`, `recoloured N`, `picked`) and `[Owner]`.
6. Ask the user, then open a PR to main and merge (merge = deploy/release).

### Tools/identity
- Git identity `riporipoteam-ctrl` / `252334652+riporipoteam-ctrl@users.noreply.github.com`. Never commit the HF token.

## Log
- 2026-12-08 16:55 CET (Hark): Duo 48085108666 on v1.1.14 (main 1eea503), remote-driven via ci/duo-ctl. Maker Pen still NOT verified fixed and NOT reached in-game:
  - The Rec Center loads fine, as do the Watch Home (rooms and thumbnails) and the Backpack (Recent tab). Keys I and 4 via tap/SendKeys did NOT open the Maker Pen in the 2026 client (blank Watch panel). Next: open Backpack > Tools > Maker Pen by click (Tools tab is at about 696,152 in 1920x1080).
  - NEW BUG: "Dorm Room ->" from the Watch Home leaves the player stuck at "GOING TO @FluxTester42's Dorm 17% PREPARING" for 5+ minutes. Player.log stops at `LoadScene.SafeLoadSceneAsync(dormroom2)` after the Tachyon connect. Likely a scene bundle download or CreationOps stall. Check the cdn worker for the dormroom2 bundle and `[Endpoint]` after 07:44:39.
  - Still in every room load: `[Network.CreationOps] TcsTimeoutException 5s` -> `Error syncing Circuits` (Tachyon v23 did NOT cure it), plus `Failed to get subscription: An error occurred` at boot and Malformed '{}' x5 and '[]' x2 (endpoint still unnamed).
  - Subscribe live update: branch `fix/subscribe-realtime` (clubs). POST/DELETE subscription now returns a fresh CreatorClubSubscriptionDTO {AccountId, ClubId, SubscriberCount} plus isSubscribed, with no-store. Unit tests not run (sandbox deps missing). Unverified in-game. If the button still doesn't flip, the client probably waits for a hub push: send a NotificationsHub frame (see accounts.app.ts pushAccountUpdate) from clubs after subscribe. That needs a RECFLARE_NOTIFICATIONS_HUB binding in clubs/wrangler.jsonc like api's.
  - Remote-control tips: /tmp-style helpers. PUT p1.txt on ci/duo-ctl through the contents API. Out branch ci/duo-2026-out-p1 publishes about 1-2 min after a set finishes. Room changes can take minutes; click results lag.
- 2026-12-05 10:45 CET (Hark) — User reported Themes/Dev Only bugs (text invisible in Dark, backgrounds unchanged, crash on pick, Dev Only empty). Wrote section 'THEMES + DEV ONLY: OPEN BUGS AND HOW-TO' with causes and step-by-step for the next AI. No code changes.
- 2026-12-05 01:00 CET (Hark) — Duo 47447097739 (build 47446555984): P2 `[Theme] ready … recoloured 20 graphics for 'Dark' … picked 'Dark'`, no faults. User asked to deploy: PR #149 squash-merged to main (2209bcb) → launcher build/release. Not yet verified: Themes card in Settings > Visuals and Dev Only cards (duo never opens Settings); in-room HUD shows little visible change.
- 2026-12-05 00:30 CET (Hark) — Duo 47441747681: `[Theme] MethodInfo code slot=11`, `ready`, then `pick fault`. Cause: Il2CppClass layout is non-stock too (ClassNs read klass+0x18). Fix: class name/namespace via API slots 112/113, field offset via 63 (feat/themes-native; bumped feat/themes-2026 1475840, trigger v0.2.100). Next: duo with run:<new build id>.
- 2026-12-04 23:50 CET (Hark) — User OK'd merges: PR #148 (purchasableitems 500) and PR #150 (img edge cache) squash-merged → deploys. Voice v21 (PR #143) was already in main. Duo 47433889362 passed but `[Theme] hook Graphic.OnEnable failed status=7` (MH_ERROR_NOT_EXECUTABLE: MethodInfo+0 isn't methodPointer in this client). Fix: runtime code-slot detection (patch-2026 feat/themes-native), bumped on feat/themes-2026 (2a8f43c, trigger v0.2.99). Next: duo with launcher_tag=run:<that build>, check `[Theme] MethodInfo code slot=` + `ready`.
- 2026-12-04 23:20 CET (Hark) — User: Watch loading is slow. Draft PR #150 `perf/img-edge-cache`: whole-response edge cache on img `GET /:key` (blob read + resize + signing cached per URL; skips range/no-store/503). Needs CI green + user OK to merge (deploys img). Next speed targets: room/store API latency (measure from duo logs).
- 2026-12-04 23:30 CET (Hark) — **Dev Only owner tools written** (`patch-2026` feat/themes-native, `RR/Patching/DevOnly.inc`): Owner Tools (+10,000 Tokens, +5 Room Boosts, Online Players, Refresh), Players online (8 slots), Player Actions (Moderator, Developer, Remove Rank, +1,000 Tokens, Send Gift, Timeout 1h, Ban, Unban, Voice Ban 1h, Remove Voice Ban). Shown only after `/api/admin/v1/whoami` = 200 (server allows ripo6000/fluxrec only). Token/base captured in Send hook via `HTTPRequest.GetFirstHeaderValue("Authorization")`; WinHTTP worker thread; results applied in the PerformUpdate pump. Not ported: Fly, Find Player letters. Build run 47435383878. Card source = Graphics Quality card (needs Visuals page instantiated; logs if not).
- 2026-12-04 23:05 CET (Hark) — PR #149 build run 47432092912 **compiled OK**. Duo test dispatched on `feat/themes-2026` with `launcher_tag=run:47432092912` (new: duo can install straight from a build artifact). Check `[Theme]` lines in 2026patch.log (ready / built Themes card / recoloured). **Dev Only cards NOT started** (usage limit): plan = same Themes.inc infra; trigger on TMP label "FPS Monitor" (Dev Only page), clone option card, Button.Press dispatch, native WinHTTP to `/api/admin/v1/*` with the bearer captured in the Send hook; owner gate = server-side admin check + name Ripo6000/FluxRec.
- 2026-12-04 23:20 CET (Hark) — **Slot map done** from live UnityPlayer (run 47424289483, artifact `duo2026-dump`): 231/232 il2cpp API slots mapped from the decrypted loader; verified against the 5 known (110/124/132/135/176). Useful: domain_get 19, domain_assembly_open 142, assembly_get_image 15, class_from_name 104, class_get_method_from_name 230, class_get_field_from_name 86, field_get_offset 63, runtime_invoke 125, class_get_type 89, type_get_object 116, method_get_param_count 108, method_is_generic 120, thread_attach 28, resolve_icall 220, gchandle_new 48. Live metadata (52 MB alloc) has plain names (Graphic, TMP_Text, set_color…), header magic obfuscated. **Native Themes** written: `game/patch-2026` branch `feat/themes-native` (b9faa9e, `RR/Patching/Themes.inc`), rrflux draft PR #149 (`feat/themes-2026`, duo seeds theme.txt P1 Flux Rec / P2 Dark). Build run 47432092912. Note: submodule-only commits do NOT trigger the launcher build (paths `game/patch-2026/**` miss the gitlink); touch the workflow file. Next: Dev Only cards (same Themes.inc infra; FPS Monitor label trigger).
- 2026-12-04 22:15 CET (Hark) — Name-based resolution plan (no RVAs needed): UnityPlayer ApiTable (RVA 0x1E9D890) holds il2cpp_* pointers in a SHUFFLED order (known: 110 method_get_name, 124 class_get_methods, 132 object_get_class, 135 object_new, 176 string_new; matches neither header nor alphabetical order). UnityPlayer.dll and GameAssembly.dll on disk are packed (.text RWX, no exports), so the slot map must come from the live UnityPlayer image. Run 47423037904 cancelled; **47424289483** also dumps live UnityPlayer (`UnityPlayer.mem.zip` in `duo2026-dump`). Next: map slot→name from the decrypted loader ("il2cpp: function %s not found" strings), then resolve UnityEngine.UI.Graphic / TMPro by name and hook Graphic.OnEnable to remap m_Color (event-driven, no per-frame scan).
- 2026-12-04 22:05 CET (Hark) — Memdump run 47416792599: ReadProcessMemory works (game survives); GameAssembly base 0x7FFB00560000 size 0x1158F000; **metadata sanity AF1BB1FA not present anywhere** (header obfuscated). Rerun **47423037904** on `ci/memdump-2026` finds allocations holding the string `UnityEngine.UI.dll`, dumps them (`alloc_*.bin`) and keeps `GameAssembly.mem.zip` in artifact `duo2026-dump` for offline header reconstruction. Endpoint triage: club/home/me, featuredrooms/current (2026 build not in FEATURED_ROOMS_VERSIONS), giftdropstore, progressionEvents/event/0 404s are intentional "none" answers; real bug = econ purchasableitems 500 → draft PR #148 (null-safe GiftDrop, room catalog failures caught). Not merged.
- 2026-12-04 21:25 CET (Hark) — Duo run 47404223530 (artifact duo2026-p1) `[Endpoint]` failures to stub next: 404 api `progressionEvents/event/:id`, `progressionEvents/record/:id`, `purchasableXpBoosts/activations`; cards `iam/me/channels/Announcements`; clubs `club/home/me`; econ `storefronts/v#/giftdropstore/:id`, 500 econ `storefronts/v#/purchasableitems`; link `pageview/consume`; rooms `featuredrooms/current`, `rooms/:id/boosts/counts`, 403 rooms `rooms/:id/boosts/:n/count`. Player.log also: `Error syncing Circuits` after CreationOps `TcsTimeoutException 5s` in the Dorm (likely the Maker Pen/circuits breakage, Tachyon side), Utf8Json `expected '[' got '{'` and vice versa (endpoint not named). The Maker Pen key script did not equip the pen (shots show Watch home only). User has NO runtime dump → branch `ci/memdump-2026`: `.github/duo-2026/memdump.ps1` + `memdump` input on game-duo-2026 (player 1 reads live process: GameAssembly image + metadata found by AF1BB1FA scan, runs Il2CppDumper, artifact `duo2026-dump`). Run **47416792599**.
- 2026-12-04 20:15 CET (Hark) — Dump run 47404578033 FAILED by design of the client: on-disk `RecRoom_Data/il2cpp_data/Metadata/global-metadata.dat` is a 52 MB filler of 0x52 bytes (50 KB compressed); real metadata is only in memory at runtime, and GameAssembly prologues are stolen too. Static Il2CppDumper/Cpp2IL can't work. Options: (a) the patch author's saved runtime dump (AGENTS.md), (b) dump process memory in the duo runner after load (scan for metadata magic AF 1B B1 FA + dump GameAssembly image), then Il2CppDumper on the memory dump. User wants: game's own UI style (not custom-drawn), no lag, published + tested in game.
- 2026-12-04 20:10 CET (Hark) — patch-2026 `main` fast-forwarded to `endpoint-inventory` (72e63ad), user OK'd. Native UI port started: branch `ci/dump-2026` adds `dump-2026-client.yml` (restores cache `client-zip-20260323.14`, runs Il2CppDumper v6.7.46, artifact `dump-20260323.14`). Next: from dump.cs take RVAs for `UnityEngine.UI.Graphic.set_color` / `TMPro.TMP_Text.set_color` → Methods.h, theme hook in Patches.cpp remapping default orange to the theme palette, persisted via playersettings `FluxTheme`. If metadata is encrypted, the dumper fails and the metadata must be decrypted from memory (Il2CppDumper-style runtime dump) instead.
- 2026-12-04 20:05 CET (Hark) — Confirmed Deploy Workers 47400351170 + launcher build 47400351609 (release `ripo-team-launcher-v1.1.3`, includes patch-2026 `endpoint-inventory` logging) both succeeded. Root cause of set 8 never running: the ctl loop hashes `p1.txt` on `ci/duo-ctl` at ctl-ready as its baseline and only runs on a *change*, so a script pushed before the run starts is skipped. Workaround: branch `ci/maker-pen-endpoints-20261204` inlines the Maker Pen steps into `.github/duo-2026/p1.txt`; dispatched game-duo-2026 run **47404223530** (launcher v1.1.3, ctl_minutes 2). Next: read its artifacts `duo2026-p1/p2` → `logs/*2026patch.log` `[Endpoint]` lines (404 / `{}` / `[]`), stub those routes with DTO shapes from RecRoomApiInfo `dtos.cs`. Still to do: merge patch-2026 `endpoint-inventory` into patch-2026 `main` (ask user).
- 2026-12-05 15:10 CET (Hark) — SESSION SUMMARY (user low on usage; said publish without testing).
  - Merged #151 (bab3f87, 14:06): Themes v2 + full-cover (patch-2026 1f6db27: big white-tinted panels/bars take theme tint, `[Theme] big` logs), new Flux Rec logo assets, endpoint stubs (progression events/xpboosts, boosts count, iam channels, pageview consume), Roomie Workers AI fallback (`@cf/meta/llama-3.1-8b-instruct`, HF credits exhausted), featured rooms for 20260323.14. Workers + Tachyon v23 (event 23 CreationOps looped back to the master sender; fixes 5 s TcsTimeout "Error syncing Circuits" on every room load + empty Maker Pen) deployed from the branch 13:36, user-approved.
  - Merged #152 (24a5633, 15:04): Watch tiled background. Real textures: `Graphic_RRLogoTilingBackground_16x9_Beige` (bundle f124b399, reads blank in UnityPy -> beige fallback colours) and `_Square`/`_Square_Beige` (bundle ae3d187bd734f8e3a2d81ed7bbd7c229, new installer block with .stock backup). Tool `game/installer/tools/apply_fluxrec_tiling.py`, CI `apply-fluxrec-tiling.yml` (runs on push to fix/watch-tiling-logo; commits assets + main.rs checksums). `scan-2026-textures.yml` lists logo textures per bundle.
  - Follow-up (this commit): seamless grid spacing (edge icons were doubled).
  - UNTESTED in duo: full-cover themes (Green/Dark/Flux Rec Home bg), Maker Pen palette/objects with v23, Roomie end-to-end, new Watch tiles, Dev Only (needs owner account). Next session: one duo (theme_p1=Green, theme_p2=Dark) on the newest launcher; check `[Theme] big`, `TcsTimeoutException` gone, `[Endpoint]` 404s, Space log `event=23 ... -> 1 recipient`.
  - Still open from before: giftdropstore version mismatch, malformed '{}'/'[]' source, Quit button, Subscribe verify, Flux Rec Plus page, RR Originals, "Byte 252" on leave.
- 2026-12-05 13:40 CET (Hark) — User OK'd deploying server + relay from the branch for testing (no launcher release, no merge). Dispatched deploy-workers + deploy-tachyon-cloud (v23) on feat/themes-2026-v2. Green duo 47518478868 (p1): 946 graphics recoloured, 0 faults, borders green, but the Home panel stayed beige, bottom nav bar orange (colour lives in the sprite texture with a white tint) and the Watch tile is still the old RR face (the patched bundle f124b399... applied, so that tile texture lives in another bundle). patch-2026 1f6db27: big white-tinted Images (>=700 wide, or 300x300, or 500x60) take the theme tint; RawImage counted as background by texture name too; logs `[Theme] big ...` lines. Launcher build trigger v0.2.103 (61327c8). New CI `scan-2026-textures.yml` lists logo/tiling textures per bundle (artifact scan-2026-textures).
- 2026-12-05 13:28 CET (Hark) — Same branch. **User: do NOT publish/merge until everything is finished and tested.** Server: api stubs `progressionEvents/event/:id` (ended empty event), `record/:id` (empty record), `progressionEvents/:id/xpboosts` [], `purchasableXpBoosts/activations` []; rooms `boosts/:playerId/count` answers 0 for another player instead of 403; cards `iam/me/channels/:channel` []; link `pageview/consume` 204. **Roomie chat was dead live** (`roomie_model_unavailable`): HF Inference credits are exhausted (router: "Purchase pre-paid credits"); `/roomieai/chat` now falls back to Workers AI llama-3.1-8b. **Maker Pen / slow room load root cause (from Space log):** CreationOps are proxied event 23 `{st,sidb,midb,oid}` sent to the master; when the sender is the master Tachyon fanned out to others only (41x "-> 0 recipients"), so the client timed out 5 s ("Error syncing Circuits") on every room load. Tachyon **v23** loops event 23 back to the sender when it is the master. Needs deploy-tachyon-cloud (user OK required) + duo proof. Dorm load measured 24 s incl. that 5 s timeout. HF token now usable from the Hark sandbox (bound to huggingface.co) for Space logs.
- 2026-12-05 13:09 CET (Hark) — PR #151 branch `feat/themes-2026-v2`: duo 47514090438 (build 47513636597) proved no theme crash (Flux Rec + Dark, 0 faults) and readable Dark text, but the Home background stayed beige. Now: patch-2026 1ed32d7 (colour themes tint every surface/grey/dark bar in the theme colour; pick sweep includes inactive UI; RawImage backgrounds named *Background/Tiling/Pattern/Panel* themed, others logged as `[Theme] RawImage`); new Flux Rec logo from the user (icon -> fluxrec.ico, launcher Flux Rec card, 2026 bundle RecRoomLogo_Sprite/Shadow/rr_tiling_logo via `game/installer/tools/apply_fluxrec_logo.py` + workflow `apply-fluxrec-logo.yml`, which also updates the md5/size in main.rs; wordmark -> loading screen `flux-rec-loading-v4.png`); rooms serves featured rooms to 20260323.14; game-duo-2026 gained `theme_p1`/`theme_p2` inputs. Build 47518120418, then duo Green/Dark. Still open: Maker Pen palette/objects, Watch/Play slow loads (404s: progressionEvents event/0 + record/0, purchasableXpBoosts/activations, club/home/me, giftdropstore, link pageview/consume), Roomie AI, Dev Only proof (needs owner account + Settings>Visuals in duo).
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

## 2026-12-06 14:45 CET — v1.1.12 PUBLISHED
- Release ripo-team-launcher-v1.1.12 (FluxRec-Setup.exe + SHA256SUMS.txt), run 47656128369 success, main 87e4d6e, patch-2026 991aaaf, Workers deployed (47654912105).
- UNTESTED (no duo run): Light/Dark themes + crash hardening, logo in-game, Flux Rec Plus token buy, troll menu, Roomie Workers AI, Create Room JSON fix.
- NOT DONE: Maker Pen palette/props empty; Watch built-in dark mode; RR+ client strings in patches.rs; open items listed above.
- Note: build-recflare-installer.yml has no workflow_dispatch and skips .github/patch-2026-target.txt; bump its trigger comment to rebuild.

- 2026-12-06 15:15 CET (Hark): Live via deploy-workers run 47659478586. (1) api `GET /api/inventions/v2/batch` answers unknown ids with published AG stubs ('Rec Room Prop') because the Maker Pen Props palette was empty (the client asks for official prop ids the DB lacks). UNTESTED in-game; names/spawn may need real data. (2) clubs `GET /club/:id` added (synthetic subscription club) for the profile Subscribe button. UNTESTED. Open: Dev Only troll menu stuck on "[Owner] waiting for the game's api token"; Create Room goto not reproduced; 404s club/home/me, cards iam/me/channels/Announcements, giftdropstore/###.

### 2026-12-08 21:20 CET — duo 48143522124 (v1.1.14 + subscribe fix merged as 6c42bfc)
- Merged `fix/subscribe-realtime` to main (user OK 20:32 CET); Deploy Workers 48143443882. Subscribe flip not yet verified in-game.
- Maker Pen reached in UI: Home > Backpack (1263,260) > Tools tab needs TWO clicks at (696,152). Tools shows Share Cam, Maker Pen, Roomie, Clothing Customizer.
- Clicking Maker Pen USE (756,754) closes the Backpack but no pen equips (no HUD/palette). Bug is before the palette: tool equip/spawn itself.
- Room load log: CircuitNodeDisplay deserialize errors on PersistenceView objects, `key '3' not present`, then CreationOps 5s timeout + "Error syncing Circuits". Likely same root as pen not spawning (CreationOps).
- Dorm Room button: no load started within 180s this run.

### 2026-12-08 21:40 CET — root-cause lead for Maker Pen / "Error syncing Circuits"
- In duo 48143522124, BOTH clients log `Last master change ... To LocalPlayer: False`. So neither client thinks it is master. CreationOps (event 23) go to the master and nobody answers, which gives the 5 s TcsTimeout and "Error syncing Circuits" (3x on p1, 2x on p2). Likely the same reason the Maker Pen does not equip.
- Suspect: the master id that tachyon sends in RR_JoinResponse / RR_RoomUpdate 102 mask 1 (`members[0].ClientId`, Program.cs ~1005-1021) does not match the client's own NGO client id. Also, the v23 loopback only runs for untargeted event 23. The targeted path (`targets != null`) breaks out before it.
- Next: log the client's local id vs the announced masterId, fix the mapping, and deploy tachyon (needs user OK), then run a duo. Expect no TcsTimeout and the pen to equip.

### 2026-12-08 21:45 CET — tachyon v24 deployed (a007653, user OK 21:30)
- v24: a targeted CreationOp (event 23) from the master now loops back to the master, and creation-ops are logged.
- Duo 48143522124, p1 in @FluxTester42's Dorm: the HUD shows the Maker Pen (M) icon. Pressing `m` opens the palette panel, but it is EMPTY (blank cream panel, no categories or cards). That is the original bug, now reproduced in the duo.
- The dorm session loaded before v24 went live, and the client dropped its Tachyon connection at the redeploy (12:32 runner time). The v24 effect is still unverified. Next duo: fresh launch, then Dorm, press `m`, take a screenshot, and grep `TcsTimeout`.

### 2026-12-08 22:10 CET — v24 result: NOT fixed
- Duo 48143522124 p1 reconnected to @FluxTester42's Dorm at 12:37 runner time, after v24 went live. It was solo with playerCount 1, so it is master. It STILL logged `CreationOps TcsTimeoutException 5s` and then "Error syncing Circuits" at 12:38:01. The Maker Pen palette is still empty.
- So the event-23 loopback (v23/v24) is not what the client waits on. Either the client drops proxied messages whose prepended sender id == its own id, or the TCS waits on a different event or reply.
- Also seen just before it: "Error handling RRBufferedRoomEvent!" (event 22 loopback barrier) and "An error occurred" at load.
- Next: get the tachyon server.log for an instance and list the event bytes the client sends after "Player joined", plus what comes back. Test the theory of sending the loopback with sender id 0 (server) instead of self.
- New duo dispatched 2026-12-08 21:59 CET (45 min ctl) for the next attempt.

### 2026-12-08 22:20 CET — tachyon v25 (89c6473) deployed; partial
- v25 stops delivering event-22 cache-removal filters (caching 6/3) and drops the event-23 loopback. Event 23 is RRClearBufferedRoomEvent `{st,sidb,midb,oid}`, NOT CreationOps. The STATUS.md line 1132 premise was wrong.
- Duo 48160161538, dorm join at 13:14 runner time (on v25): "Sender ID is not of expected type byte!" is GONE. Still present: CreationOps TcsTimeout 5s, which fires ~0.05 s after "Player joined", so the request was sent ~5 s earlier, during load. The Maker Pen palette (key m) is still blank.
- Next: find which proxied event the client sends during load that awaits a reply. Get the relay server.log for this instance with the event bytes and caching from 13:14:20 to 13:14:30 runner time.

### 2026-12-08 22:32 CET — UI lead: scrapped Themes still hooked
- The v1.1.14 patch log shows `[Theme] ready; theme 'Light'`, so Themes::Start still hooks Graphic.OnEnable, SetColor, Button.Press and CanvasRegistry.PerformUpdate, and recolours live UI. Pressing `m` opens a blank palette with no exception and no endpoint call, which points to the UI side.
- PR #166 (branch fix/no-themes, submodule fix/no-themes) comments out `Themes::Start()`. The PR launcher build is running. Next: publish its artifact as a non-latest prerelease, run a duo with that launcher_tag, go to the Dorm, press `m`, take a screenshot. Merge only with the owner's OK.

### 2026-12-08 22:40 CET — Root cause found for the Circuits sync timeout and empty Maker Pen palette
- The owner confirmed the palette was blank before Themes existed, so the Themes lead (PR #166) is dropped and not merged.
- Relay log (hf-token-check run 48165089535): in the proxied header [event][b1][caching][hasTargets][b4], b4 is Photon's ReceiverGroup. Events 22/23/24/27/31/34 use b4=1 (All); event 29 uses b4=0 (Others). The server echoed only event 22 to the sender, so solo All events went to 0 recipients. CreationOps timed out 5 s after the event-24 burst (relay 21:14:24.990, client 21:14:29.88).
- Fix: Tachyon v26, commit ec37e2f on branch fix/tachyon-v26-receivers. All echoes to the sender, MasterClient routes to the master. Waiting on the owner's OK to deploy, then a duo test (Dorm, press m, screenshot).

### 2026-12-08 23:40 CET — Tachyon v26 deployed and verified for Circuits sync
- deploy-tachyon-cloud run 48171402648 (branch fix/tachyon-v26-receivers, ec37e2f) succeeded at 23:00 CET with build=v26 live. The owner approved deploys and retests for this fix without asking.
- Duo 48171488056 (launcher v1.1.14): the Dorm loaded solo with 0 `TcsTimeout` and 0 `Error syncing Circuits` in the whole client log, where v25 hit both on every load. Root cause confirmed.
- Maker Pen palette screenshot is NOT captured yet. The ctl script went to the Rec Center, and later TAB and click inputs had no effect (the watch never opened in set 2). Next: fresh duo, stay in the starting Dorm, press `m`, screenshot.
- Still to do: merge fix/tachyon-v26-receivers to main so main matches the deployed server.

### 2026-12-09 00:15 CET — v26 retest: Circuits sync fixed, palette STILL blank
- Duo 48177946166, set 3 (front, tap:TAB, Home tile, Dorm arrow, `m`): the Dorm joined at client 15:09:11 with 0 TcsTimeout and 0 Error syncing Circuits, but the Maker Pen palette is still an empty cream panel (shot ctl_3/m3_palette).
- Opening the palette logs no exception, warning, or endpoint call. The CreationOps timeout was a real bug but not the palette cause. Next lead: palette content (CategoriesNestedListConfig / maker-pen catalog) is populated client-side. Find which config or data feeds it.
- Duo nav note: SendKeys `key:{TAB}` stopped working, so use `front` then `tap:TAB`. The login script ends in the Rec Center.

### 2026-12-09 07:45 CET — real palette lead: CreationOps handler KeyNotFound key '3'
- Duo 48177946166 client log: every room load (14:42:08, 14:47:19, 15:09:05 runner time), right after `BufferedEventHelper Waiting to receive buffered message`, logs 2x `KeyNotFoundException: key '3'` in `CreationOps.RTKFLMISILA<a,b>.PDBDXWKUGJP(int, IDictionary, CancellationToken)`, called from `NQNFUQKKGRF(VZZVUJOFUEN)` via the Netcode message queue.
- So with v26 the CreationOps message now reaches the handler, but its parameter dictionary lacks key 3, and the handler crashes before building the palette data. Not yet checked: whether v25 logged this too.
- Next: Tachyon v27 diagnostic that logs the event-23/24 payload hex (and the forwarded body) to see which dict is missing key 3 and what fills it (sender actor? request id?). Then fix, deploy, duo: Dorm, `m`, screenshot.
- 2026-12-09 22:15 CET (Hark) — Tachyon v28 (0c827a7, branch fix/tachyon-v26-receivers, deployed, NOT merged): never deliver cache-removal filters (caching 6/3) for any event. v27 hex log showed event 24 {oid}-only filter echoed to sender -> CreationOps KeyNotFound key '3'. Duo runs 48393089112/48396906213/48401758683 (ci/duo-2026 p1.txt): 0 KeyNotFound; `m` in Dorm opens Maker Pen Tutorial -> tick Don't show (381,684) -> SKIP (588,1005) -> TAB -> Maker Pen equipped in hand with Create Cube/Menu/Shortcuts/Drop hints. Open: Menu (right mouse) via synthetic rclick shows no palette and logs nothing; panel right after SKIP is an empty cream watch page. Next: send right-click via hold-style input / check palette page population.
- 2026-12-09 23:05 CET (Hark) — Duo 48409003744 (ci/duo-2026 10cea04): right mouse held 700ms with Maker Pen in hand -> still no Menu palette, nothing logged. Unknown if synthetic mouse_event reaches the game's raw input. Next: try the Menu key binding / manual right-click by owner.
- 2026-12-10 00:12 CET (Hark) — Duo 48423602515: watch SETTINGS (1704,1010) opens Game Settings > Controls tab: VIEW CONTROLS (948,384), CHANGE CONTROL SCHEME (948,477), Auto Sprint, Sprint mode, camera. No per-action rebinding listed. Added runscript verb scroll:X,Y,N. Next run (ci/duo-2026) opens View Controls + Change Control Scheme.
- 2026-12-10 09:10 CET (Hark) — Duo 48489918505 + 48493129550: Control Scheme dialog renders with blank/empty option boxes (no Classic to pick, no log error; log shows 'Applied KEYBOARD_MOUSE Control Scheme: DEFAULT'). Backpack opens from watch Home (1263,260) but Tools tab (708,165) only hovers, never switches, with synthetic clicks. View Controls lists Move/Look/Jump/Sprint/Crouch/Interact/Drop/Right Primary/Right ADS; pen hint confirms Menu = right mouse. Synthetic rclick still opens nothing.
- 2026-12-10 14:50 CET (Hark) — Released: merged fix/tachyon-v26-receivers (v26-v28) to main on user's request.
- 2026-12-10 14:53 CET (Hark) — USER CONFIRMED in-game: Maker Pen palette and everything is back after v28 release. Empty-palette bug CLOSED (root causes: ReceiverGroup echo v26 + cache-removal filters v28).

## HANDOFF 2026-12-10 15:25 CET (Hark, usage running out) — READ THIS FIRST
### Done
- **Maker Pen palette: FIXED + user-confirmed in game (14:53 CET).** Tachyon v26 (ReceiverGroup echo) + v28 (no cache-removal filters) merged to main as 2c72b37 (already deployed on relay; no launcher change needed).
- Duo workflow (`ci/duo-2026`, commit after 7d0d813): `launcher_tag` may now be `run-<buildRunId>` → downloads artifact `Ripo-Team-Launcher-Setup` from that launcher build run (PR builds can be tested without a release; uploads.github.com release upload fails from Hark's sandbox). Job got `actions: read`.
- runscript verbs: `scroll:X,Y,N`, `rclick` holds 700 ms.

### In flight (check first)
- **Quit Game fix — PR #168 (branch `fix/quit-button`, NOT merged).** patch-2026 branch `fix/quit-button` commit 5bafea1: `QuitFix` namespace at end of `RR/Patching/Themes.inc`, started from `Send` hook (`QuitFix::Start()` in Patches.cpp ~851). Hooks `UnityEngine.Application.Quit()` / `Quit(int)` via il2cpp API, logs `[Exit] Application.Quit(n) requested`, terminates process after 4 s if still alive. Launcher build run 48562056537 succeeded.
- Duo run **48565463121** (workflow_dispatch, launcher_tag=run-48562056537) running at 15:25 CET. Check artifact `duo2026-p1` → `logs/FluxRec_2026patch.log` for `[Exit] quit hooks quit0=1 quit1=1` (proves hook installs) and shots `s1_thisroom, s2_click1, q3_profile_self, q2_misc_bottom, q2b_misc_bottom`.
- Still UNKNOWN: where the Quit Game button is in the 2026 watch (not on Settings Controls/Misc top). Look at q2_misc_bottom / q3_profile_self shots. Then script: click Quit → check log for `[Exit] Application.Quit` and that the process ends. If the button never calls Application.Quit, find what it calls instead (log is silent today).
- If the hook works: ask the user to merge PR #168 (merging to main builds + publishes the launcher = needs user OK).

### Subscribe (real-time flip) — not yet verified
- Server code (clubs.app.ts, merged 6c42bfc) returns fresh DTO + `isSubscribed` on subscribe/unsubscribe, `/subscription/mine/member` lists caller's subs (needs auth header; returns [] if no auth — check client actually sends Bearer there, if not the button never flips).
- Duo nav: watch People tab (1116,1020) = Friends list only (shows FluxTester43 offline). Try THIS ROOM tab (1260,1020) → click P2 (FluxTester44) → profile → Subscribe; screenshot before/after; P2 profile also check count.
- Watch bottom bar x (client 1920x1080, y=1020): Profile 225, Home 381, Play ~537, Customize ~681, Create ~825, Store ~969, People 1116, This Room 1260, Chat 1404, Notifications ~1548, Settings 1704/1716.

### Findings this session
- Control Scheme dialog (Settings > Controls > Change Control Scheme) renders EMPTY boxes in CI; View Controls list renders after a scroll. Menu = right mouse (pen hint). Synthetic rclick never opened the palette in CI, but the user confirmed the palette works with a real mouse → CI input limitation.
- Backpack Tools tab click (696,152 / 708,165) only hovers in CI; pen equips via `m` tutorial path (tick 381,684, SKIP 588,1005, TAB).
- 404s still logged: link `/pageview/consume`, clubs `/club/home/me`, cards `/iam/me/channels/Announcements`, econ `/api/storefronts/v#/giftdropstore/###`. Boot error "Failed to get subscription" (econ CampusCard UpdateAndGetSubscription path). Autosave error: `ControlPanelCircuitObject.SerializeTo` NullReference on MoveableWhiteboard/Eraser in Dorm.

### Remaining TODO (priority)
1. Finish Quit (above) → merge #168 with user OK.
2. Verify/fix Subscribe flip (above).
3. Stub the 4 404 endpoints with correct DTO shapes (RecRoomApiInfo dtos.cs).
4. Older Open work list above (voice, Byte 252 on leave, master migration, 3 match test failures, RR Originals, Roomie, dorm load stall).
- Themes scrapped (PR #166 unmerged, leave). Browser play undecided — don't start.

### 2026-12-10 20:35 CET
- Duo 48565463121 was NOT a valid Quit test: `.github/duo-2026/config.env` sets `LAUNCHER_TAG` and overrides the dispatch input, so it installed release v1.1.14 (no `[Exit] quit hooks` line). Fixed: config.env on ci/duo-2026 now `LAUNCHER_TAG=run-48562056537`; push started a new duo. **Set it back to the release tag after testing.**
- Check new run's p1 log for `[Exit] quit hooks quit0=1 quit1=1`. Quit button location still unknown: Settings > Misc scroll (scroll:960,600,-60) did NOT scroll in CI (q2b shot shows top of Misc). Try mouse-wheel over the list or drag the scrollbar (x≈1765).
- Same 4 404s still logged (link pageview/consume, clubs club/home/me, cards iam/me/channels/Announcements, econ giftdropstore). Subscribe endpoints all 200.

### 2026-12-10 20:45 CET — 404 sweep
- Root cause of link `/pageview/consume` + cards `/iam/me/channels/:channel` 404s: the stubs were on main since 10a6d02, but `deploy-workers.yml` never deployed `link`/`cards`. Dispatched deploy-workers with workers=link,cards and added both to the workflow's default list, paths, and diff regex.
- clubs `/club/home/me` 404 is CORRECT ("no home club", the client expects it). econ giftdropstore v3 returns 200 for normal ids, and the 404 is id-specific (low priority).
- Quit-fix duo running on ci/duo-2026 (c263135, launcher run-48562056537). Check `[Exit] quit hooks` in p1 log. Revert config.env LAUNCHER_TAG afterward.
- Still open (bigger): byte-key 252 on leave, dorm load stall, master migration, 3 match test failures, Subscribe flip unverified in game.

### 2026-12-10 21:30 CET
- QUIT FIX VERIFIED (duo 48628187880): `[Exit] quit hooks quit0=1 quit1=1 slot=3`, then `Application.Quit(0) requested`, then `still running after 4 s; terminating process`. Shot s2_click1 shows the game closed to the desktop. PR #168 merged to main (b176ded), and the launcher build publishes from main.
- link/cards 404s fixed live (204/200). The duo log now has 0 404s.
- ci/duo-2026 config.env restored to ripo-team-launcher-v1.1.14 (1b5ed1e). Bump it to the new launcher tag once published.
- Still open: Subscribe flip (in-game check), dorm load stall, byte-key 252 on leave, master migration, 3 match test failures.

### 2026-12-10 22:05 CET — match fixes (pushed to main, deploys match worker)
- `playerDormInstance`: the remembered session dorm is now reused only when it belongs to the caller's build AND (it's this LoginLock's own row OR no other device is live). Before, it was returned unconditionally, so a second build/device rejoined the first one's Photon dorm (the known ~18-25% dorm load hang). Fixes 2 failing match tests and is the likely dorm-stall cause.
- openapi test: added `GET /tachyon/shard` to the expected list. Match suite: 122/122 pass.

### 2026-12-10 22:10 CET
- PUBLISHED: launcher **v1.1.15** (Quit fix) is the latest release. Match worker dorm fix (83dfeea) deployed. Bump ci/duo-2026 config.env LAUNCHER_TAG to ripo-team-launcher-v1.1.15.
- Left: Subscribe flip (user to test in game); Byte 252 log line on leave = PlayerCount key in Tachyon join room props (Program.cs ~1036), harmless; econ UpdateAndGetSubscription returns {} for non-Plus, which is likely the boot "Failed to get subscription" (harmless).
- 22:27 CET: USER says dorm load stall was ALREADY fixed before 83dfeea. Close it. 83dfeea stays as extra hardening (only the LoginLock owner reuses a dorm). Only Subscribe in-game check remains open.

## USER REQUEST 2026-12-10 22:29 CET (full spec, do all, test before "done")
In-game bugs:
1. Subscribe button on player profiles (and other profile buttons) don't update in real time.
2. Slow loading into rooms; slow room lists and UI in the Watch and Play pages.
3. Store and Backpack items: the 3D models don't display.
4. Pop-up shops (Rec Center and other RR Original rooms): some items show as an "Update your game" shirt placeholder. Fix them to show the real items.
5. Gift boxes (gifted, bought, or from a shop): many say "failed to load item, saved to inventory" instead of showing the item with wear/save.
6. New-account flow: the final button says "Play Rec Room". Rename it to "Flux Rec", and have it go to the Orientation tutorial instead of the Dorm.
Flux social (repo `flux`):
7. Game accounts log into Flux with the same username/password. Anyone can sign up on Flux without the game; when they later log into the game, it continues avatar customisation and then the tutorial.
8. Redesign the Flux site to match Flux Rec (blue). Twitter/X-like posts, text and images.
9. Shop on Flux: buy tokens, Flux Rec Plus, and room boosts with Flux Tokens (no real money yet). Real-time sync into the game, with no room switch or restart.
10. Earn tokens by posting pictures on Flux and from daily randomised challenges (in game and on Flux).
11. In-game camera photos go to the Flux profile. Public photos post to the feed; private ones stay visible only to the owner and can be posted later with text.
- 22:45 CET: PR #169 (fix/popup-shop-unrenderable): every storefront drops the 52 known 2026-unparseable CAIs (pop-up shops showed them as the Update-your-game shirt). Awaiting merge OK. Findings: cdn avatar bundles all serve 206 (12/12 sample), so missing models are NOT the cdn. api GetCustomAvatarItemCurrentSavesForLegacyAvatarItems always returns {} (no legacy-desc to CAI map in data), which is the likely cause of gift "failed to load item" and missing 3D previews for legacy items. Needs a log from a duo run that opens the store or a gift. econ tests: 12 failing on main already (objectives/bulkpurchase/rewards).
- 23:10 CET: PR #169 merged (06040e6), econ deployed OK. PR #170 (feat/flux-rec-label, patch-2026 05df2b9): TMP_Text.set_text hook rewrites "Play Rec Room" to "Flux Rec". Launcher build 48655245110 SUCCESS, untested in game (needs duo with LAUNCHER_TAG=run-48655245110 in config.env, look for "[Text] ... hook=1"). Duo 48654927910 (ci/duo-2026 12b2949, v1.1.15, Watch/Backpack shots) still running: check artifacts for backpack shots and item-load errors. Orientation routing after signup is NOT fixed (server already seeds Orientation; needs a client log of a new account).
