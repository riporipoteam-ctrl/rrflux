# Latest session (append to HANDOFF.md Log next time it is edited)

- 2026-12-20 10:50 UTC — **v1.1.75 — challenges UI fix (patch-2026 f9b8fc8).**
  - Limited Time tab still visible: the 2026 Watch tabs are RRUI buttons, not UnityEngine.UI.Button/Toggle, so ClickableAncestor() returned null and the hide retried 20x then gave up while the tab stayed active. TabHideTarget() now climbs from the label to the whole tab cell (stops at the shared row by checking where Daily/Weekly labels live, or before page/PageBar/Router/ProgressionEvents boundaries) and hides it; labels containing "limited time" other than the [PageBar] title are treated as the tab (plural/cased variants covered); hidden cell is widened once siblings are known; pooled re-activation re-hides.
  - Daily auto-redirect loop: the v1.1.48+ redirect test used the Limited Time tab label's activeInHierarchy as "limited page showing", which is true whenever the tab row exists, so Daily was pressed every second and the page kept snapping back to Daily. That automatic Daily press block is removed.
  - Limited Time page: PumpProgressionPage now deactivates the ProgressionEvents page root directly (SetActive(false), which actually removes it) and asks WatchUI.ShowDailyChallenges at most twice per activation, instead of the endless 1.5 s retry; title match accepts "Limited Time Challenge(s)".
  - Server unchanged: /api/progressionEvents/active already answers 0, Daily objectives configure from /api/config/v2, Weekly from /api/challenge/v2/getCurrent. Not play-tested on Windows; CI build pending.

- 2026-12-20 10:20 UTC — **v1.1.74 — radio music bundled (1.1.73 build failed on a scope typo) as local files.** Launcher downloads the 9 full station MP3s into `<install>/Radio/` before launch if missing (progress “Downloading radio music (n/9)…”); Radio.inc plays a local file as one looping AudioClip via file:// (no 60 s chunk prefetch/network boundaries; silence/underrun watchdogs skipped; native loop restored), with automatic fallback to the GitHub stream if a local request fails. Cargo 1.1.73 + patch-2026 893b445.

- 2026-12-20 10:10 UTC — **v1.1.72 — launch-day hotfix: event create, settings toggles, likes/favorites, freshness.**
  - Discovery alias: the installed launcher maps ns.rec.net to the OLD `fluxrec-api.ripo-ripoteam.workers.dev` worker, which still advertised `fluxrec-api/auth/econ` and served pre-December API code (POST `/api/playerevents/v1` 404, no create aliases). Deploy workflow now deploys the current api/auth workers under the `fluxrec-api`/`fluxrec-auth` aliases too, so the discovery doc and API routes the game uses are current.
  - Event create: accepts form posts flattened as `PlayerEvent.Name` / `PlayerEvent[Name]` / JSON `PlayerEvent` blob, case-insensitive fields, camelCase; added `/api/playerevents/v2/create`; notification hub RPCs bounded (900 ms) so a busy DO cannot hang the create.
  - Settings toggles: playersettings reads prefer KV (fast) with hub fallback; writes commit KV and answer immediately, hub mirror + `PlayerSettings.Refresh` run in the background (250 ms warm window, retry + push). No more 503 rollback/snap-back when the global hub is slow.
  - Likes/favorites: PUT cheer/favorite is now idempotent set-true (was `NOT col` toggle, so a client retry/double-click removed the like). Un-like still uses DELETE. Authenticated edge-cache hits older than 2 s are rebuilt in api + rooms so counts/state don't stay stale.
  - Tests: playersettings 19/19 green; api/rooms typechecks green. Some rooms feed-cache tests in the repo were already failing before this change (public-feed s-maxage drift + shared test DB races) and are untouched.
  - Not play-tested on Windows. Build/deploy pending at commit time.

- 2026-12-19 14:50 UTC — **v1.1.71 (patch-2026 pending) — low-end/laptop performance pass.**
  - Launcher paint: GDI+ `Graphics` contexts cached per HDC in gui_aa.rs (was one GdipCreateFromHDC/delete per shape, dozens per repaint); library window keeps a persistent double-buffer (no full-window CreateCompatibleBitmap per paint); static backdrop (canvas/wash/glow/rail/brand) rendered once per size+theme and blitted; carousel screenshots decoded lazily one per timer tick instead of before the first window shows.
  - Launch reliability: injector ready wait 20s -> 45s so first-run fingerprint hashing on slow HDD/CPU laptops does not abort the launch.
  - Patch (Radio.inc): playing pump ticks at 120 ms unless prefetch is ready (40 ms for the boundary swap); NativeScan 300 ms busy / 1500 ms idle; full-scene FindObjects scan sparse (15 s once adopted) and always immediate after scene reset.
  - Not play-tested on Windows; CI build pending.

- 2026-12-19 12:49 UTC — **v1.1.70 (patch-2026 `3bdd727`) — radio stutter/random-stop fixes, loading lag throttle, Limited Time redirect fix, launcher text cleanup.**
  - Radio: buffer/prefetch timeouts are progress-based (25 s with no new bytes, 4 min ceiling) instead of fixed 20 s/40 s, so slow connections finish downloading instead of restarting forever.
  - Radio: underrun/silence watchdogs keep an in-flight, still-progressing prefetch instead of disposing it; part swap now runs even while paused so playback resumes the moment the prefetch lands.
  - Perf: Radio full-scene FindObjects scan throttled 950 ms->4 s while playing and 500/600 ms->1.2/2.5 s idle (it scanned every ~0.5 s even in rooms with no Radio, hitching room loads/loading).
  - Challenges: Limited Time tab hide no longer requires Daily/Weekly peer context; Limited Time page redirect no longer stops after 5 tries (1 request / 1.5 s while page active, re-arms each activation).
  - Launcher: removed leftover placeholder/tech/marketing strings (CDN mirror tagline, RIPO TEAM / ... eyebrows, Referee ANTI-CHEAT, etc.) in gui_library.rs and gui.rs.
  - Not play-tested on Windows; CI build pending.


- 2026-12-19 12:24 UTC — **v1.1.69 (patch-2026 `7a86072`, rrflux `2ffa191`) — radio self-heal when music stops.**
  - Playing state now verifies every second that AudioSource.clip is still our stream part (native Radio could replace the clip / leave it silent forever); re-sets clip + volume + Play if hijacked.
  - Underrun recovery: if a 60 s part ends without a ready prefetch (`remaining < -0.75`), immediately request the next part via `BeginPartRequest` instead of waiting on a stalled prefetch; buffer timeout 120s→40s, prefetch timeout 60s→20s.
  - Stuck-silence watchdog: source silent >6s (or pause >9s) while Playing restarts the stream at the next part; returning radio prop after a room load is re-adopted instead of permanent GoOff.
  - Build run 50486951206 green; release `ripo-team-launcher-v1.1.69` has FluxRec-Setup.exe. Not play-tested on Windows.


- 2026-12-19 12:15 UTC — **v1.1.68 (patch-2026 `5307121`, rrflux `3cd6347`) — radio for every player + low-end devices.**
  - Root cause of radio breaking on other players / new accounts: `appliedNativeTrack` stored the station id (42..50) while the now-playing track number on a shorter native list (8 tracks in Orientation/new accounts) is base+1..base+9 (9..17). The mismatch re-triggered `radioPendingPick` every 450 ms and restarted the station in a loop. Now the raw track number is stored per pending pick (`radioPendingTrack` / `pendingNativeInst`).
  - `IsRadioExtended` validates the live tracks array (length base+9 + first station name) instead of trusting the pointer map; every Radio prop in the scene is extended on a slow full-scene pass (v1.1.67 returned after the first adopted prop); `radioSceneReset` clears props on scene unload;
  - Radio pump no longer depends on focus/Ultra: `UiRuntime::Update` calls `radioPump()` before the `Ready()` gate (survives Ultra faults on low-end GPUs and unfocused/VR windows); the Win32 WM_TIMER pump also pumps while idle; timer resolution (timeBeginPeriod) is raised only while a station plays.
  - Removed the `resolveFailed` latch on a transient part-request failure (retry muted); unparseable now-playing text no longer turns a station off.
  - Build run 50486118149 green; release `ripo-team-launcher-v1.1.68` has FluxRec-Setup.exe (23,135,744 bytes). Not play-tested on Windows in this session.


- 2026-12-06 14:45 CET — **v1.1.12 (PR #164, branch feat/v1.1.12-all).** Owner asked for everything finished and published. NOT play-tested (no duo run).
  - Themes v9 (patch-2026 main `2c34811`): Names = {Light, Dark}; index 0 = stock UI, 1 = Dark. Dark: surfaces incl. beige/peach (s<0.45,v>0.62) -> slate, all non-accent text -> white, big near-white -> slate 0.16. Colour themes, AccentHue removed. `originalSprites` + `RestoreBakedSurface` puts baked art back on Light. `ClearBoxes` makes grey option/title boxes alpha 0 (still raycast). Option 0 uses the template directly (stray "Low" fix). Pick clears picker pointers if the card died.
  - Not done: exposing the game's own built-in Watch dark mode (no class name found offline).
  - Logo: `assets/fluxrec-icon.png` is now the closed mark (from fluxrec-logo.png, keyed transparent, 0.92 padding); `apply_fluxrec_logo.py` trims, uses 0.78 scale and fits width x height (old code drew a square into non-square textures). `fluxrec.ico` regenerated (installer + assets). Logo bundle rebuilt by CI (ec2355f); tiling workflow dispatched on the branch.
  - Flux Rec Plus: `DevOnly::BuildPlus` card under Themes for every player; GET econ `/api/subscriptions/v1/prices`, POST econ `/api/CampusCard/v1/PurchaseWithTokens` (host = api. -> econ.). Server price already 10,000 / 6,500 Saturdays (UTC). Server strings Rec Room Plus -> Flux Rec Plus (catalog, econ, www). In-client 2026 "Rec Room+" localisation strings NOT patched (unknown location).
  - Owner tools: +5 Levels self (tool 3 replaces "Online Players"), actions +5 Boosts / +5 Levels per player. `progression/set` accepts `add_levels`.
  - Roomie: `runChatModel` tries `@cf/meta/llama-3.1-8b-instruct-fp8`, `llama-3.2-3b-instruct`, old id.
  - Create Room: rooms clone accepts JSON body and Name/roomName casing (guess at cause, unverified).
  - Still open: Maker Pen Props palette empty (owner screenshot 2026-12-06), Dev Only empty (B5), theme-switch crash unverified, duo login needs password resubmit, client RR+ strings.

## Earlier

- 2026-12-06 12:45 CET — **v1.1.11 / themes v8 + Roomie remote-image vision (PR #163).**
  - Check it shipped: release `ripo-team-launcher-v1.1.11` exists with `FluxRec-Setup.exe`. If it does not, PR #163 was not merged or its `build-windows` failed, and live is still v1.1.10.
  - **NOT play-tested.** The owner asked for no CI test on this one and is testing by hand. Every claim below is from reading source and the patch diff, not from a screenshot.
  - patch-2026 PR #8 squash-merged to patch main as `c1aa831`. rrflux submodule moved to it (`99c7df8`). Launcher 1.1.10 -> 1.1.11.

- **CORRECTION to the earlier "v1.1.10 fully confirmed" note: that note was wrong.**
  - The duo run 47636446621 against v1.1.10 did NOT reach the in-game UI. Screenshot OCR showed "Password required. Please resubmit your password." on `settings_root`, `rc_this_room`, `rc_120` and the other supposed in-game shots.
  - So the 8 theme-tile clicks landed on the login screen, not on Settings > Visuals. The live theme-click crash (Pink/Green) is still UNVERIFIED either way.
  - What that run does prove: the startup theme pass recolours 946 graphics with 0 faults, and `BottomRow` / `BackgroundFill` (in `ImageTemplate`) take the theme colour on the boot/login UI.
  - No in-game Watch, This Room, Maker Pen, Store or People surface has ever been through a themed CI run. Fix the duo login first (the account needs its password resubmitted), then rerun.

- **Themes v8 changes (`Themes.inc`, `NeutralizeBakedSurface` and `NameLooksLikeContent`):**
  - `barShape`: w >= 400, h 20-420 (was w >= 520, h 36-360). `panelShape`: w >= 320, h >= 160 (was 420 / 220).
  - New `buttonShape`: w >= 120, h 22-180. Lets orange/peach button and tab shells through the shape gate.
  - `fullWidth` (the "skip the name check" override) is now `w >= 620 && (barShape || panelShape)` (was `w >= 780`). Button-sized shells still must match `SurfaceName` on their own or their parent's name.
  - Media names added to the protected list: `snapshot`, `imagecontent`, `itemthumb`, `cardimage`.
  - **Known risk to check first when testing:** `buttonShape` plus a parent named panel/container/menu/bar can match a small Image that is really artwork. `IsImageContent` and the tint gate (near-white or orange/peach only) still guard it, but if an item card or icon turns into a flat coloured block on a non-Default theme, this rule is the cause. Narrow it by dropping the parent-name match for `buttonShape`.
  - The patch-2026 "Native 2026 x64" check fails in ~12s on every theme PR (v6.1, v7, v8). That is `format.ps1 -Check`, not a compile error: the apply workflows format with Linux clang-format, which disagrees with the Windows one. The real compile is rrflux `build-windows`. Worth fixing properly by running `format.ps1` on a Windows runner.

- **Roomie (`server/apps/ai/src/roomie-builtin.ts`):**
  - Vision fallback used to return "vision unavailable" whenever the client sent the snapshot as an https URL, because Workers AI cannot fetch a URL. New `remoteImageBytes()` downloads it first (15s timeout, 6 MB cap) and passes bytes to Llama 3.2 11B Vision, then LLaVA 1.5 7B.
  - Chat (Llama 3.1 8B), STT (Whisper v3 turbo) and TTS (Deepgram Aura "angus") already had Workers AI paths. Nothing in Roomie needs Hugging Face credits now.
  - Still not exercised from a live client. If vision returns an error, accept the Llama 3.2 Vision licence once in the Cloudflare dashboard (AI > Models > llama-3.2-11b-vision-instruct).
  - This file is only live after the workers deploy that runs on merge to main. Confirm the deploy job passed; there is no typecheck on the PR itself.

- **Still open:**
  - **Live Pink/Green theme-click crash:** unverified, see correction above.
  - **Theme selector layout and remaining orange surfaces:** shipped code, no in-game screenshot yet.
  - **Maker Pen:** chip lists are live (`whiteglove1` 96 GUIDs, `whiteglove2` 7). Whether the client now draws the palette is unverified.
  - **Slow loading:** img worker already has 30-day immutable cache, edge cache and an in-isolate resize cache; store catalog caches 5 min. Nothing cheap left server-side. Remaining slowness is bundle download size on the client.
  - **RunTheBlock:** no room save/blob exists in rrflux, patch-2026 or Hugging Face. Cannot be restored without an external archive copy.
  - **PR #90 (Roomie realtime bridge to RipoBot):** do NOT merge; needs a live RipoBot Space and `ROOMIE_SERVICE_TOKEN`.
  - **Stale branches to delete:** `fix/themes-v8-contrast`, `fix/themes-v7-watch-live-switch`, `style/themes-v7-build` in patch-2026.

- 2026-12-06 10:45 CET — v1.1.10 / themes v7. patch-2026 PR #7 squash-merged to patch main as `0a96d5f`. PR #162 merged to rrflux main (`e3edb7a`), published 10:06 UTC.
  - v7: `NeutralizeBakedSurface` accepts orange/peach/beige baked art (sat >= 0.18, v >= 0.45, hue <= 0.16 or >= 0.97) as well as near-white; names add `bottomrow`, `bottom row`, `imagetemplate`; `RecolorOne` remaps a live switch from the tracked ORIGINAL colour.
- 2026-12-06 00:52 CET — v1.1.9 merged (bded989, PR #161), themes v6.1.
- 2026-12-06 00:35 CET — v1.1.8 published 23:24 UTC (PR #160 squash ef45d5c): uncropped logo (aspect-preserved, 0.86 of the texture square).
- 2026-12-06 00:10 CET — v1.1.7 published 23:05 UTC (themes v5, Maker Pen palette fix PR #158).
- 2026-12-05 22:20 CET — PR #157 (507002c), v1.1.6, themes v4. Root cause of duplicate v1.1.4/v1.1.5 build: submodule stuck at 9f1bd6f.
- 2026-12-05 17:15 CET — PR #155 (0440e60), v1.1.5.
- 2026-12-05 16:40 CET — Launcher build fixed PR #154 (a5c6d05). v1.1.4 published 15:58 UTC.
