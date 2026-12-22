# DEV CHANNEL — "Flux Rec Dev" (added 2026-12-21, branch `dev`)

Owner-only test channel so features are tried before the public game. Public game,
public workers, `main`, `ripo-team-launcher-v*` releases and the public updater are untouched.

- **Branch:** `dev` (from main). Never merge to main without the owner.
- **Workers:** `.github/workflows/deploy-workers-dev.yml` (push to `dev` touching server/**)
  deploys 19 workers as `<name>-dev.ripo-ripoteam.workers.dev`
  (notify, econ, rooms, discovery, auth, accounts, api, lists, clubs, cdn, img, match,
  commerce, ai, chat, ns, link, cards, playersettings). `server/scripts/dev-prepare.mjs`
  rewrites wrangler.jsonc in the runner only: `-dev` names, `-dev` service/DO targets,
  D1 `recflare-dev`, KV `fluxrec-dev-<BINDING>`, JWT key `JWT_SECRET_DEV` (dev tokens are
  invalid on public workers and vice versa), no crons.
- **Data:** D1 `recflare-dev` (id d0f392e2-4f94-4c35-9e1b-40b64390149d) seeded once from a
  read-only export of prod `recflare` on 2026-12-21 (60,170 statements, 17.6 MB). Reseed:
  push to dev with `[reseed]` in the commit message.
- **Login gate:** auth worker refuses to issue any token (403 `access_denied`, "Flux Rec Dev is
  a private test channel…") unless the account username is in `DEV_ALLOWED_USERNAMES`
  = `Ripo6000` only (set only on dev; FluxTester42/44 removed 2026-12-22, CI duo runs use the
  public workers). `create_account` (signup / guest / anonymous) is refused 403 on dev before any
  account row is created. Unset on public = no-op.
- **Public launcher v1.1.80:** owner signs in inside Ripo Team Launcher (Account) as Ripo6000 →
  Library shows a second entry "Play Flux Rec Dev": same install folder, injector started with
  `<game dir> %LOCALAPPDATA%\RipoTeamLauncher\FluxRecDev\2026patch.dll`; that overlay ini has
  ApiHost=api-dev. Drop a dev-built 2026patch.dll in `...\FluxRecDev\override\` to test
  unreleased patch changes; otherwise the public DLL is copied. Public files never written.
  api/auth `/` discovery doc uses DOMAIN+SUBDOMAINS only when `DEV_CHANNEL=1`.
- **Dev launcher:** `.github/workflows/build-flux-rec-dev.yml` (push to `dev` touching
  game/**) runs `game/installer/tools/dev-channel.sh` (CI-only rebrand) and builds
  `FluxRecDev-Setup.exe` with ns host `api-dev.ripo-ripoteam.workers.dev`. Own install dir
  `C:\Games\FluxRecDev`, `%LOCALAPPDATA%\FluxRecDev`, shortcuts "Flux Rec Dev Launcher",
  uninstall key `RipoTeam.FluxRecDev`, window title "Flux Rec Dev [DEV]", update prefix
  `fluxrec-dev-v` (no such releases are published, so it never self-updates; install new
  artifacts by hand). Delivered as workflow artifact `Flux-Rec-Dev-Setup` (30 days), not a release.
- **Known dev limits:** cdn.rec.net / img hosts in the 2026 patch still map to the public
  cdn/img (read-only for dev; dev tokens can't write there). Tachyon = existing public relay.
  Dev shares the account's 100k req/day Workers quota — keep dev traffic small.
- **Request-cap evidence:** `agent/cf-usage` probe (diag/cf-usage/report.json) shows the
  `api` worker alone at ~768k invocations/24h, ~240k/hour from ZAG at 12–14h CET on
  2026-12-21, 99.97% HTTP 200 — i.e. a client-side API polling/retry loop, not cdn Range
  chunks, is the main burner. Moving cdn/img off run_worker_first is NOT done yet (their
  blobs live in R2/blob store, so it needs a GitHub-Releases/HF mirror + client URL change).
- **dev-perf (2026-12-22, merged to dev only):** 20 more constant GET answers served
  asset-first from api `static-assets/` (quickPlay getandclear, progressionEvents/active,
  purchasableXpBoosts, images/v2/named, rooms/v1/filters, customAvatarItems flags, …) = 0
  Worker invocations; 20s per-caller edge cache on POST friendOnlineStatus; notify hub
  answers SignalR pings via setWebSocketAutoResponse (DO stays hibernated); api logs one
  `reqstat <METHOD> <path>` line per request ONLY when DEV_CHANNEL=1. To get real per-endpoint
  counts after an owner session on Flux Rec Dev: bump `diag/run-trigger` on branch
  `agent/cf-paths` (read-only Workers Logs query, writes diag/cf-paths.json). The 12-21
  ZAG spike is NOT attributed to an endpoint yet: the free-plan Workers Logs query does not
  group invocation events by path, only console lines. Colo ZAG != one client.

# Flux Rec — HANDOFF: Radio Stations 42–50 (Update 50)

Written 2026-12-18 ~15:10 CET for another AI to take over.
Owner: **Ripoyt** (Europe/Sarajevo), Flux Rec username **Ripo6000** (capital R),
accountId 121. Launch target: **Saturday 2026-12-19**.
Previous general handoff backed up as `HANDOFF-2026-12-16-backup.md` next to
this file — read it for non-radio context (crash rollback, SmartScreen, Android).

## 0. THE TASK, IN THE OWNER'S OWN WORDS (do not reinterpret)

> Put the radio stations in the **in-game radio**. There is a radio in every
> Dorm room and in the Maker Pen as an object. There are already **41 songs**
> in that radio (Rec Room OST). **Keep the 41 songs. From track 42 add the new
> radio stations** (42–50), with station names. Track 50 = THE NORTH POLE FM
> (Santa DJ). Perfect volume, well optimised.

Explicitly **NOT** wanted, already tried and rejected angrily by the owner:
- ❌ A "Flux Radio" card in Settings > Visuals. Owner never asked for this.
  It was invented, shipped in v1.1.50, and was not even visible there.
- ❌ One signature song per station (~3 min). Tracks 42–50 are the **full
  station mixes** (27–44 min each, DJ talk + SFX + songs).
- ❌ Replacing/relabelling tracks 1–41. They stay exactly as the game ships.
- ❌ Bundling the audio into the launcher/build. Stream it.
- ❌ Serving audio through Cloudflare Workers (100k req/day free cap, already
  blown twice; see §9).

**Proof rule (owner judges only by what he can open and see):** done = owner
opens the native Radio prop menu in his Dorm and sees `42/50: FLUX FM` …
`50/50: NORTH POLE FM`, picks one, and hears that station. Merged code, green
CI, uploaded MP3s and log lines do NOT count. Never claim "published/working"
before that screenshot exists. Owner has been burned by exactly that claim
three times on this feature (v1.1.50, v1.1.51, v1.1.52 — all still 41/41).

## 1. CURRENT STATE (2026-12-18 afternoon)

- Launcher **v1.1.52 is published** and is what the download page serves, but
  owner tested v1.1.51 (screenshot: native Radio menu `41/41: Homestead
  Varmint`, Prev/Play/Next, Loop/Shuffle — that screenshot is the exact target
  surface) and reported v1.1.52 also still has no stations (15:09 CET:
  "BRUH YOU STILL DIDNT ADD IT"). **Radio is NOT in the game. Treat every
  prior claim as unproven.**
- Station audio itself is finished, uploaded and streaming-verified (§3).
  The only missing piece is the in-client hook that extends the native
  radio's track list from 41 to 50 and plays the stream. That hook has been
  written twice and has never once been observed running in the real client.
- No `[Radio]` log from the owner's machine has ever been collected. That log
  is the single most valuable missing artefact (§6, step 1).

## 2. THE 9 STATIONS

98 songs total across 9 stations (DJ voices, SFX/whooshes, full songs; most
songs are normal love/summer/city/party, only a few anthems mention Flux Rec;
perreo songs are clean). Owner favourites: FLUX FM, LOBBY CLASSICS.
Top songs: "Meet Me in Flux Rec", "Golden Hour Groove", "Ctrl+C Ctrl+V".

| Track | Station | Genre | Songs | Mix length |
|---|---|---|---|---|
| 42 | FLUX FM | pop anthems | 11 | 33.1 min |
| 43 | NEON FM | 80s | 11 | 33.4 min |
| 44 | F-ROCK | rock | 11 | 33.4 min |
| 45 | LOBBY CLASSICS | funk/disco/hip-hop | 11 | 33.1 min |
| 46 | VELVET FM | chill R&B/soul | 10 | 30.1 min |
| 47 | STROBE FM | EDM/hype | 9 | 27.2 min |
| 48 | PERREO FM | Spanish/Latin (clean) | 10 | 29.9 min |
| 49 | RIMO CTRL FM | copycat comedy (parodies a former member's copy team) | 10 | 30.2 min |
| 50 | THE NORTH POLE FM | Christmas, Santa DJ | 15 | 43.9 min |

Note name variants: in-game label in current patch code is `NORTH POLE FM`;
owner calls it **THE NORTH POLE FM**. Use owner's name.

## 3. WHERE THE AUDIO IS (exact locations)

### 3a. Live stream files — USE THESE URLs IN GAME (already uploaded)

GitHub Release (pre-release, not Latest) in `riporipoteam-ctrl/rrflux`:
`https://github.com/riporipoteam-ctrl/rrflux/releases/tag/radio-update50`

Direct asset URLs (302 → CDN, HTTP Range verified `206 Partial Content`,
e.g. `Content-Range: bytes 0-1023/23844362` for track 42):

```
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/42-flux-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/43-neon-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/44-f-rock.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/45-lobby-classics.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/46-velvet-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/47-strobe-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/48-perreo-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/49-rimo-ctrl-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/50-north-pole-fm.mp3
https://github.com/riporipoteam-ctrl/rrflux/releases/download/radio-update50/manifest.json
```

Encoding: MP3 **96 kbps CBR**, 44.1 kHz stereo, Xing header, no ID3.
CBR on purpose: byte offset = seconds × 12,000, so Range seeking / joining
mid-station is exact. Loudness −14.8…−15.0 LUFS uniform, true peaks ≤ −0.5
dBFS, all 9 decode-checked zero errors. Total 211,932,888 bytes (202.1 MiB).
Listener bandwidth 43.2 MB/hour. Content-Type will be
`application/octet-stream` — specify `AudioType.MPEG` explicitly in Unity.
Client must follow the 302 and keep the Range header across it (unproven
in-engine).

Per-file size / duration / SHA-256 (from `stream/manifest.json`):

| Track | File | Bytes | Duration s | SHA-256 |
|---|---|---|---|---|
| 42 | 42-flux-fm.mp3 | 23,844,362 | 1986.966 | 5ccae04a08050f2734d176c4b65fe5e1bdb89d4f2fb972adbac60868e82ddf8f |
| 43 | 43-neon-fm.mp3 | 24,041,848 | 2003.421 | d3e13bc6882dec81adc024842ea750358778817033eafc9f3e688476e1e47eab |
| 44 | 44-f-rock.mp3 | 24,036,832 | 2003.009 | d4066e7e63100f181de878493c7920fb4e0749049e968bedd10b29f5eafd01e5 |
| 45 | 45-lobby-classics.mp3 | 23,846,243 | 1987.127 | ef9ce8377c41eac04f602c60ad08c7402d8efaaab683715148e410ce4fe0acc7 |
| 46 | 46-velvet-fm.mp3 | 21,702,426 | 1808.478 | 7fa021724fdc2bf2ae62a146ce3c1b40c6f67164cb78172328b86b317d8fbd49 |
| 47 | 47-strobe-fm.mp3 | 19,593,090 | 1632.691 | c2d6231c2a2d40ccbc729f29e8955b096600c4bc3649f785e6458ac33fc0b308 |
| 48 | 48-perreo-fm.mp3 | 21,542,556 | 1795.143 | 208473d18ba4a41899b09ddd16c902df23f9219ac2bd92cbb02238571fe9e46b |
| 49 | 49-rimo-ctrl-fm.mp3 | 21,733,146 | 1811.021 | cea2e718b6f1071a39dacee937dcb1c63339e492351c5044201e9b13f1c867cf |
| 50 | 50-north-pole-fm.mp3 | 31,592,385 | 2632.640 | a0da972e9d1f36de6bd10407408327045a2f293e84f9c977d89d9f829f4d2b5b |

Sync design already in code: position = UTC epoch mod duration
(epoch 2026-01-01T00:00:00Z, `kEpochUtc = 1767225600.0`), so everyone hears
the same point of the station like real radio. Gain trim in code targets
−14 LUFS (+0.8…+1.0 dB per station — see station table in Radio.inc).

### 3b. Local files (Bob's workspace, `~` = /home/hatch)

- Stream encodes (same bytes as uploaded):
  `~/workspace/fluxrec/radio-update50/stream/42-flux-fm.mp3` … `50-north-pole-fm.mp3`,
  plus `manifest.json`, `README.md` (encoding/hosting rationale).
- Original full mixes (128 kbps, 282.6 MB total, old songs first then new,
  DJ + SFX): `~/workspace/goals/flux-rec-public-launch/files/radio/full/`
  - `flux-fm-OLD-AND-NEW.mp3`, `neon-fm-OLD-AND-NEW.mp3`,
    `f-rock-OLD-AND-NEW.mp3`, `lobby-classics-OLD-AND-NEW.mp3`,
    `velvet-fm-OLD-AND-NEW.mp3`, `strobe-fm-OLD-AND-NEW.mp3`,
    `perreo-fm-OLD-AND-NEW.mp3`, `rimo-ctrl-fm-OLD-AND-NEW.mp3`,
    `north-pole-fm-EXTENDED.mp3`
  - ⚠️ That folder also contains older `-FINAL`, `-FINAL2`, `-EXTENDED`,
    `-full`, `-full-v2` mixes. Only the files above are the current stations.
- Individual songs: `~/workspace/goals/flux-rec-public-launch/files/radio/<station>/`
  (flux-fm, neon-fm, f-rock, lobby-classics, velvet-fm, strobe-fm,
  perreo-fm, rimo-ctrl-fm, north-pole-fm), DJ clips in `.../radio/dj/`,
  SFX in `.../radio/sfx/`, lyrics in `.../radio/lyrics/`.
- Station/song manifest (wire from this, do NOT glob folders — duplicate
  copies exist: Corazón de Oro ×3 identical, Ctrl+C Ctrl+V ×2, Trace It ×2):
  `~/workspace/goals/flux-rec-public-launch/files/radio/stations.json`
- Station bible / production notes:
  `~/workspace/goals/flux-rec-public-launch/files/flux-rec-radio-stations.md`,
  `.../files/radio/PRODUCTION-STATUS.md`
- Update-50 pack manifests:
  `~/workspace/goals/flux-rec-public-launch/files/radio/update-50/update-50.json`
  and `update-50.m3u` (tracks 1–41 marked keep-unchanged; the earlier
  signature-song pack was moved to `update-50/signature-songs-removed/` —
  do not use it).

### 3c. Radio design/investigation docs (read before coding)

All under `~/workspace/fluxrec/radio-update50/`:
- `native-radio-class.md` — native class hunt (most important, §4 below)
- `native-radio.md` — native prop facts, exact 41-track list
- `native-hook/IMPLEMENTATION.md` — current native implementation + gaps
- `native-hook/helpers.md` — which patch helpers exist in scope
- `native-hook/duo-plan.md`, `native-hook/duo/.github/duo-2026/radio-proof.ps1`
- `patch-design.md` — original (Settings-card) design; streaming engine parts
  still relevant, surface decision superseded
- `SHIP-CHECKLIST.md`, `CANDIDATE-STEPS.md`, `UPLOAD-HANDOFF.md` (partly stale)
- `~/workspace/proactivity/update-50-correct-stations-2026-12-17.md`

## 4. HOW THE NATIVE RADIO WORKS (best current knowledge)

**Proven in the real 2026 client (owner screenshots):** the Radio is a
physical boombox prop pre-placed in Dorm/Rec Center/Lounge, also spawnable
via Maker Pen Palette → Props → Toys. Grab + rotate it toward you → menu
titled "Radio" with "Now playing: 41/41: Homestead Varmint", Loop track,
Shuffle, Prev / Play / Next. **There is no track-list UI** — you cycle with
Prev/Next and the label shows `N/total: name`. So the whole job is: make
total = 50 and names 42–50 = station names; Prev from track 1 must wrap to
50, Next from 41 must go to 42.

**From Jan 2021 Cpp2IL dump (public repo `Uranium-Waffles/Jan2021-Cpp2Il-Dump`,
plain names; 2026 layout UNPROVEN — names may be obfuscated/changed):**
- Class `RecRoom.Radio : MonoBehaviourPun`, menu `RecRoom.RadioScreen`.
- Track list = serialized field **`SFXTrack[] tracks`** (no enum).
  Other fields: `audioSource`, `trackTextMesh` (TMP), `_tool`,
  `pauseDuringGameInProgress`, `randomInitialTrack`, `defaultInitialTrack`,
  `defaultToTrackLoop`; runtime current-track int, paused/shuffle/loop.
- `RecRoom.SFXTrack : ScriptableObject` fields: `friendlyName` (string),
  `guid` (SerializedGuid), `clip` (AudioClip).
- `PlayNextTrack()` / `PlayPreviousTrack()` wrap on `tracks.Length`.
  `GetNowPlayingString()` = `"{cur+1}/{tracks.Length}: {friendlyName}"`.
  → Appending 9 SFXTracks to a new 50-length array makes the native menu
  show `42/50: FLUX FM` … with zero menu patching. This is the intended route.
- Set-track sends RPC `RpcRadioSyncState(int, float, bool, bool, bool)`;
  receiver bounds-checks and **silently ignores out-of-range indices** (2021)
  → unpatched/mobile clients probably ignore 42–50 rather than crash (verify).
- Room persistence stores track **guid**, not index → stations need stable
  fake GUIDs or saved rooms restore the wrong/native track.
- Shuffle/random pick over `tracks.Length` (will include stations — fine).
- End-of-track auto-advance exists → streamed clip length must be real, or
  handle advance yourself, or it will skip early/late.
- 2021 field offsets/RVAs are that build only — **do not use in 2026 patch**.
- No server hook exists: rrflux search for Sport Funk/Homestead Varmint = 0;
  gameconfigs have no radio keys. Catalogue is client-side only.
- Track 1 = "Sport Funk", track 31 = "Rec Room Theme",
  track 41 = "Homestead Varmint" (full 41 list in `native-radio.md`).
  Count history: Oct 2019 "17 New Radio Tracks (40 Total)", +1 = 41. ✔

**Why 2026 names/RVAs are not in hand:** no dump.cs/metadata anywhere;
on-disk metadata is 0x52 filler, magic obfuscated in memory; static dump
impossible. `ci/dump-2026-out` branch doesn't exist. patch-2026
`Methods.h`/`Offsets.h` have no Radio/Audio entries. Some 2026 class names
are plain, others obfuscated. Fallback evidence: `duo2026-dump` artifact
from Actions run `47424289483` (expires ~2027-01-03) contains `alloc_*.bin`;
`strings alloc_*.bin | grep -i radio` would confirm plain names offline.
Memdump workflow exists only on branch `ci/memdump-2026`.

## 5. WHAT WAS ALREADY BUILT AND SHIPPED (and why it failed)

Repos (GitHub `riporipoteam-ctrl/`):
- `patch-2026` — native C++/IL2CPP client patch, `2026Patch/src/RR/Patching/`.
  Radio code lives in `Radio.inc`. rrflux references it as gitlink
  `game/patch-2026`; bump via branch + `.github/patch-2026-target.txt` +
  bump workflow (pushing target to main alone is a no-op; submodule-only
  commits don't trigger launcher build — touch trigger path in same push).
- `rrflux` — server (Cloudflare Workers), Rust launcher `game/installer/`,
  workflows. **Merging to main publishes a public launcher release.**
  Never re-publish a changed binary under an existing version tag; always
  bump Cargo.toml + Cargo.lock to the next unused version.
- `flux` — website; download page resolves newest `ripo-team-launcher-v*`
  release with `FluxRec-Setup.exe` (never `releases/latest` — that's iOS).

Timeline:
1. **v1.1.50** (2026-12-17 22:25 UTC, patch merge `0617deb`, Radio.inc 1027
   lines): Settings > Visuals "Flux Radio" card, default ON on owner's
   "just publish" order, never duo/in-game proven. Owner: no stations in
   radio, nothing in Visuals either. Card only built when Ultra's pump saw
   the "Graphics Quality" label — fragile chain, apparently never built.
   (That evening's "failed to connect to recnet error code summer" was
   Cloudflare quota 429/1027, not the radio patch. Do not rollback for it.)
2. **Native rewrite** (2026-12-18): new Radio.inc 1241 lines
   (`~/workspace/fluxrec/radio-update50/native-hook/src/2026Patch/src/RR/Patching/Radio.inc`,
   stub syntax-check clean only). Design: probe in pump (1s scan, main
   thread, SEH) resolves `Assembly-CSharp` `RecRoom.Radio/RadioScreen/SFXTrack`
   (+ no-namespace fallback), logs methods/field offsets; fail-closed gate
   (extend only if tracks len == 41 and endpoint names match); builds new
   50-array via `byteArrayNew(objectClass(old),50)`, copies 41 native,
   appends 9 cloned SFXTracks renamed to stations with placeholder native
   clip, write-barrier stores, UiRuntime GCHandle roots; detection parses
   `GetNowPlayingString()` `42/50:`…`50/50:`; streams station into the
   prop's own AudioSource (spatial), epoch sync, buffer/seek/drift,
   volume duck/restore, native pause/loop respected; kill switch
   `FLUXREC_DISABLE_RADIO=1`, default ON.
3. **v1.1.51** (2026-12-18 13:28 UTC, patch PR #15 merge `8a1aa8b`, rrflux
   PR #228 merge `268d774`, build run `50304361571` success — first MSVC
   compile proof): shipped on owner's order without duo proof.
   Owner screenshot: still `41/41: Homestead Varmint`.
   Root cause found after: `mFindObjects` (FindObjectsOfType) was only
   resolved in `Themes::Start`, which is OFF on current main, and Radio's
   `ResolveCardHelpers()` never filled it → `ResolveNative()` hard-failed
   every scan → extension never reached. Deterministic 41/41.
4. **v1.1.52** (2026-12-18 afternoon, patch main `31e84f01eb726cb82f3ef8ad1a1408881a598b21`,
   rrflux PR #229, build run `50309571913` success, main `6f23c0d`):
   resolves `mFindObjects = Method(cObject, "FindObjectsOfType", 2)` in
   Radio helpers; friendly-name gate relaxed to either endpoint
   (`Sport Funk` OR `Homestead Varmint`).
   Release: https://github.com/riporipoteam-ctrl/rrflux/releases/tag/ripo-team-launcher-v1.1.52
   Direct: https://github.com/riporipoteam-ctrl/rrflux/releases/download/ripo-team-launcher-v1.1.52/FluxRec-Setup.exe
   (23,266,304 bytes, SHA-256 `2138e7e575d84c06406ccc3137d5845418bcab669460f404ec559c7fe90bb7cc`,
   ranged GET 302 → 206 verified.)
   **Owner report 15:09 CET: still not added.** So at least one more gate
   fails silently. Nobody knows which, because no owner log was collected.

5. **v1.1.54** (2026-12-18 14:56 UTC, patch PR #17 squash `7252944`, rrflux PR #231 `135c23b`,
   Windows CI green): track class is derived from the live `tracks[]` element when
   `RecRoom.SFXTrack` is absent. Owner confirmed stations 42-50 are now VISIBLE in
   the native Radio menu, but selecting them played native Rec Room OST tracks
   (the cloned placeholder clips) instead of the station MP3.
6. **v1.1.55** (2026-12-18, patch PR #18 squash `a6a24945fef551839319a0f70c675d1930992faf`):
   root cause from the 2026 client memory dump (`duo2026-dump`):
   `UnityEngine.UnityWebRequestAudioModule` has no `DownloadHandlerAudioClip.set_streamAudio`
   (symbol absent from the whole client), so `ResolveAudio()` failed its all-or-nothing
   required-method check before starting any download; the cloned SFXTracks (clips copied
   from native tracks 1-9) kept playing as OST. Fix: `set_streamAudio` is now optional
   (streaming when present, otherwise full MP3 download then play the decoded AudioClip);
   `AudioSource.set_resource`/`get_resource` are preferred with `set_clip`/`get_clip`
   fallback; the native placeholder is muted BEFORE resolve/network work and failures
   retry muted (never restore the native OST); full-download mode waits for `isDone`
   (120 s timeout), `Play()` then `setTime`; `method resolved` log now names streamAudio
   mode. Owner in-game confirmation still pending.

7. **v1.1.56** (2026-12-18, patch-2026 `f7e80350`, rrflux `fc03459`):
   Radio: stations 42-50 now play the FULL mix from 0:00 (UTC-epoch `PosFor()` live sync
   removed) as a queue of frame-aligned 60 s MP3 byte ranges (`kPartBoundsNN`, HTTP Range
   per part, prefetch next part while current plays, switch at the boundary with
   `PlayOneShot` / clip-swap fallback, loop back to part 1 at end of mix). No whole 30-min
   decode on the main thread -> removes the start/switch freeze and lag; unit volume
   bumped +2.5% linear (`kVolumeBump = 1.025f`). Leaves stations: native placeholder stays
   muted, `FLUXREC_DISABLE_RADIO=1` kill switch retained. New `[Radio]` log lines:
   `chunked-from-start parts=... first=bytes=...`, `prefetched part i/N`, `part i/N started`,
   `part 1 ... failed/buffer timeout`, `native pause detected`, `PlayOneShot failed`.
   Server loading: CDN `/assets` worker now caches full object in Cache API and serves
   ranges/304 locally (was headBlob+getBlob per request); rooms list/by-ids/room detail
   + `customAvatarItems` get short public cache headers (`stale-while-revalidate`).
   Windows patch CI green; launcher release `ripo-team-launcher-v1.1.56` built.
   Owner in-game confirmation still pending.

8. **v1.1.57** (patch-2026 `5ca60b3`, rrflux this commit):
   Radio: fast Next/Prev scrolling no longer bounces stations backwards — native Radio
   component disabled while a Flux station plays (stops its end-of-track auto-advance
   hijacking the 60 s chunk source), track detection debounced (450 ms settle, 120 ms
   scan), placeholder muted as soon as stations 42–50 appear; overwrite guard reasserts
   stream/volume if native takes the AudioSource back. Background playback: sets
   Application.runInBackground + clears AudioListener.pause while a station is on, so
   minimizing/alt-tab keeps the radio playing until the game closes. Watch loading:
   rooms + api workers now use the Cloudflare Cache API for public Cache-Control GETs
   (rooms TTL 120s/SWR 600s, avatar items 300s/1800s). Launcher/AV: Defender exclusions
   automatic (opt-out FLUXREC_DEFENDER_EXCLUSION=0), covering game dir, launcher/installer
   exe+folder, %LOCALAPPDATA%\FluxRec and related processes; applied on install + start.
   Owner in-game confirmation pending.

Reusable from current code: station table/URLs/durations/gains, epoch sync,
streaming pump state machine (wait-for-buffer, drift, loop-restart),
`ResolveAudio`, kill switch. Remove/ignore: entire Settings-card block
(still present in file, unchained via `radioBuildCard=nullptr`), `FluxOptR`
parsing. Known couplings/risks: pump rides Ultra/UiRuntime (focus-gated,
≤4 Hz; `FLUXREC_DISABLE_ULTRA=1` kills the route); card-helper resolution is
all-or-nothing (one missing helper = no radio at all); GCHandle rooting
released on scene unload while radio pointers persist; UnityWebRequest
audio module may be IL2CPP-stripped; GetAudioClip overload trap; seek into
stream + GitHub 302/Range in-engine unproven; placeholder clip length =
native song length (scheduler); GUID persistence may restore native twin;
one active station stream at a time; Windows only (Android/iOS/Quest get
nothing via patch route — flag this, owner wants same build everywhere).

Stale copies — do NOT base work on these:
`~/workspace/fluxrec/radio-update50/patch/Radio.inc`,
`native-hook/current/Radio.inc` (1027-line Settings-card version).
Current source of truth is patch-2026 main `31e84f0` / the native-hook
`src/.../Radio.inc` (1245 lines with v1.1.52 fix).

## 6. EXACT NEXT STEPS (in order — do not skip step 1)

1. **Get the owner's `[Radio]` log from v1.1.52 before writing any code.**
   Ask owner to launch v1.1.52, enter Dorm, open the radio menu, then send
   `FluxRec_2026patch.log` (search game folder, `%LOCALAPPDATA%\FluxRec\`,
   also `2026patch.log`). The probe already logs the diagnosis; grep `[Radio]`:
   - `enabled by default … NATIVE Radio prop` absent → patch not loading /
     old build installed / kill switch set. Check installed version first.
   - `probe … class=null` → 2026 class name/namespace differs from 2021.
     Go to step 3 (discovery), do not guess names.
   - `probe FAILED radio=… sfx=… screen=…` or `field/method missing` →
     field/method names changed; log lists what resolved — fix names from it.
   - `card helper resolution incomplete` → all-or-nothing helper gate is
     killing native radio for unrelated UI helpers. Decouple: native path
     must only require its own helpers (mFindObjects, mClone, byteArrayNew…).
   - `native scan instances=0` → FindObjectsOfType overload/type wrong, or
     scan runs before Dorm radio exists / inactive objects excluded.
   - `probe instance … tracks=41 first=… last=…` + `gate mismatch` → names
     differ from Sport Funk/Homestead Varmint; adjust gate to logged reality.
   - `native EXTENDED tracks 41->50` but menu still /41 → extension applied
     to a different instance than the menu's, or menu caches label/array,
     or a second Radio instance (MakerPen/RecCenter) is unextended.
   - `native station detected` but no audio → streaming layer: check
     `pick … url=`, `GetAudioClip failed`, `stream failed`, `buffer timeout`,
     `playing … len=` lines.
   Guessing and shipping blind is exactly what produced v1.1.50–52. Stop that.
2. **Fix only what the log proves broken**, smallest change, keep fail-closed
   gates and kill switch, nothing added to the loading path (a previous
   patch crashed joins at 18% loading — see backup handoff; bounded scans,
   no recursive UI walks, no work unfocused).
3. **If class/field names are dead in 2026, discover — don't invent:**
   a. Strings-search `duo2026-dump` artifact `alloc_*.bin` (run 47424289483)
      for `Radio`, `RadioScreen`, `RpcRadioSyncState`, `GetNowPlayingString`,
      `SFXTrack`, `friendlyName`.
   b. Log-only probe build: enumerate Assembly-CSharp classes/methods
      containing "Radio"/"SFX"/"Track"; observe TMP label text
      `41/41: Homestead Varmint` via existing TextFix funnel to find the
      owning component; log GameObject hierarchy of the boombox prop.
   c. Fresh memdump via `game-duo-2026.yml` on `ci/memdump-2026` if needed.
4. **Candidate build, then proof BEFORE public ship** (owner may again say
   "just publish" — if he does, publish, but say plainly it is unproven):
   - patch-2026 branch → rrflux draft PR (Cargo version unchanged on
     candidate; merging publishes). Build must be MSVC-green; stub-check
     is not proof.
   - Duo proof is currently **broken**: runs #128–#131
     (`50169316528`, `50307449586`, `50308741680`, `50310449195`) all failed
     at Launch for both players — launcher exit 1 after
     `[setup] fresh install detected - patches configuration written`,
     empty stderr, desktop-only screenshot, game never launched.
     Candidate-independent (v1.1.50/51/52 identical). Fix duo Launch first
     or use owner test as the gate. Dispatch is browser-only
     (Actions → Game duo test 2026 → branch `ci/duo-2026` →
     `launcher_tag=run:<build-run-id>`, ctl 25–60 min; `run:` prefix enables
     radio steps). Note `radio-proof.ps1` runs before the ctl loop.
     Budget ONE run per candidate — duo burns Cloudflare Workers quota.
   - Proof checklist: Rec Center join no crash → Dorm radio menu screenshot
     `42/50: FLUX FM` (Next from 41) and `50/50: THE NORTH POLE FM`
     (Prev wrap from 1) → each station 42–50 picked, `[Radio] playing <id>
     len≈manifest duration` → back to native track, station stops, volume
     restored → Loop/Shuffle/Pause sane → MakerPen-spawned radio also 50 →
     second client in same room doesn't crash on 42–50 → kill switch
     `FLUXREC_DISABLE_RADIO=1` gives plain 41 → no pump faults in log.
5. **Ship:** merge patch to patch-2026 main, one batched rrflux main push,
   Cargo bump to next unused version (1.1.53+; never reuse 1.1.50/51/52),
   verify release asset size/SHA + ranged GET 206, verify
   `flux.sitey.my/download` serves the new version (it has served stale
   versions before — "empty update" trap), then owner screenshot = done.
6. **After it works:** stable fake GUIDs for stations, THE NORTH POLE FM
   label, remove dead Settings-card code, decide Android/Quest/iOS story
   plainly (patch route is Windows-only), update this handoff.

## 7. PASTE-READY PROMPT FOR THE OTHER AI

```text
You are taking over Flux Rec "Update 50" radio for owner Ripoyt.
Read HANDOFF.md fully first. Task: put 9 radio stations into the NATIVE
in-game Radio prop (Dorm/Rec Center boombox, Maker Pen object) as tracks
42-50, keeping the existing 41 Rec Room OST tracks unchanged. Menu must
show 42/50: FLUX FM ... 50/50: THE NORTH POLE FM via Prev/Next, and picking
a station must stream and play it. NOT a Settings>Visuals card (tried,
rejected). NOT signature songs (full 27-44 min station mixes). Audio is
done and live at github.com/riporipoteam-ctrl/rrflux/releases/tag/radio-update50
(96kbps CBR MP3s, Range/206 verified) - stream, never bundle, never serve
via Cloudflare Workers. Current launcher v1.1.52 still shows 41/41 on the
owner's machine; v1.1.50/51/52 all failed the same way. FIRST get the
owner's FluxRec_2026patch.log [Radio] lines and diagnose from evidence -
do not guess-ship. Native design: RecRoom.Radio SFXTrack[] tracks array
extended 41->50 (2021 dump; 2026 names unproven). Proof = owner screenshot
of native menu 42/50 + station audible. Nothing is done before that.
Launch is Saturday 2026-12-19. Keep code/commits clean and professional.
Secrets never go in chat. Batch fixes into one push; merging rrflux main
publishes a launcher, so bump version and verify download page after.
```

## 8. OWNER / PROJECT RULES THAT APPLY

- Same exact **2026 build (2026032301)** on every device; never substitute
  an older build, never claim PC client is 2023.
- Owner grants full autonomy incl. merges/deploys; don't ask approval in
  chat (system cards may still pop — batch into one push, keep working).
  Do everything yourself; only ask him for things only he can do (device
  test, log file, ID/phone verification).
- Don't go terse when he's pushing — full honest breakdowns. Own misses in
  one plain line, then fix. Never promise unlimited/smooth/never-again.
- Casual tone private chat only; code, commits, docs, posts clean.
- Secrets (passwords, keys, tokens, codes) never in chat, never repeated,
  never embedded in a space/build. A near-full-admin GitHub PAT was pasted
  in chat 2026-12-14; revocation unconfirmed — never use/repeat it.
- Performance: everything ~2s, no lag/crashes. Radio must add zero
  loading-path work.
- "Social media" in owner mandates = Flux social site (flux.sitey.my).

## 9. LAUNCH CONTEXT YOU MUST NOT BREAK (Saturday 2026-12-19)

- **Cloudflare Workers free cap 100k requests/day** is the main launch risk
  (blown 2026-12-16 night and 2026-12-17 evening; resets 01:00 CET).
  Burn ≈225–330 req/player-hour before cuts, ≈312–465 player-hours/day
  after static-offload cuts. 1,000 logins alone exceed the cap.
  No verified free unlimited host exists (searched all night 2026-12-18;
  GitHub cannot host the dynamic API, only static snapshots/Releases).
  Owner has **no credit card, no PayPal** — do not re-ask. Waves (~400
  Saturday, rest Sunday) vs blast decision still pending with owner;
  announcement draft prepared, nothing posted. Don't burn quota on probing
  or repeated duo runs Friday/Saturday.
- Windows is the supported launch route; PCVR via Link/SteamVR likely;
  Android phone not public-ready (companion → Google Play redirect, no
  login proof); iOS IPA and standalone Quest APK built, login unproven.
- Unsigned launcher triggers SmartScreen; no legitimate free fix by
  Saturday; never tell users to disable Windows Security. Owner rejected
  redirecting downloads to itch.io.
- Multiplayer is Tachyon relay (not Photon), proven only with 2 clients.

## 10. KEY LINKS / IDS

- Radio release: https://github.com/riporipoteam-ctrl/rrflux/releases/tag/radio-update50
- Launcher v1.1.52: https://github.com/riporipoteam-ctrl/rrflux/releases/tag/ripo-team-launcher-v1.1.52
- Download page: https://flux.sitey.my/download
- Repos: `riporipoteam-ctrl/rrflux`, `riporipoteam-ctrl/patch-2026`,
  `riporipoteam-ctrl/flux`
- Patch main (radio): `31e84f01eb726cb82f3ef8ad1a1408881a598b21`
- Duo branch: `ci/duo-2026` (script head `210d661`); broken Launch, §6.4
- Local radio root: `~/workspace/fluxrec/radio-update50/`
- Local station audio root:
  `~/workspace/goals/flux-rec-public-launch/files/radio/`

---

## 11. ANDROID 2026 — HANDOFF FOR ANOTHER AI (2026-12-20, launch day)

Owner Ripoyt demand, verbatim intent: **playable Android TODAY, 2026 build,
cross-play synced with other devices, everyone seen in same rooms.**
Older/2023 build is acceptable ONLY if synced/cross-play proven — it is not
(see walls). Do not publish an Android download until login + same Rec Center
instance with a PC player seen moving/chat is proven on a real device.
No fake "done", no emulator-crash loops as proof.

### Copy-paste prompt for the next AI

```text
You are taking over Flux Rec Android. Read HANDOFF.md section 11 in
github.com/riporipoteam-ctrl/rrflux first, then the mobile/android code and
tachyon-server STATUS/docs. Owner Ripoyt needs a PLAYABLE 2026 Android build
with cross-play: same account, same Rec Center instance as PC players,
everyone seen moving/chatting. 2023/older is only acceptable if that exact
cross-play is proven (previous work says it cannot: Photon vs Tachyon).
Known walls: PairIP/Play licence logo->white->Google Play redirect on
untouched 2026 phone build (game delisted Jun 2026), re-sign crashes
libpairipcore.so, TLS pinning to hardcoded ns.rec.net, Tachyon stock-key
gate. Companion v0.5.3/v0.5.4, Quest APK phone test, and PC streaming
stopgap already exist — do not redo them blindly. Find a legitimate route
to a working 2026 Android client (authorized non-PairIP flavour, Quest APK
adaptation, Play library reinstall path, server/config seam, or clean-room
client), build it, test on a real ARM64 device or cloud real device (not a
crashing emulator), and prove login + cross-play with screenshot/log.
Report plainly what works, what wall remains, and never publish a download
that white-screens or redirects to Google Play. No secrets in commits.
Owner has no card/PayPal; free routes only. Flux Rec is public, team is
Ripo Team, no location/timezone mentions in anything user-visible.
```

### Walls confirmed 2026-12-20 (swarm + Tony/Astra consult; Tony 503, Astra agreed no confirmed native route)

1. **PairIP / Play licence (fatal for untouched 2026 phone build):**
   logo -> white screen -> Google Play, before server bootstrap. Not a
   VPN/DNS/activity bug. Game delisted Jun 2026 shutdown; Play-first install
   unavailable to new users. Only exception: same Google account that
   originally installed may reinstall via Play -> Manage apps -> Not
   installed. If absent there, dead. Do NOT uninstall expecting reinstall.
   Re-signing crashes `libpairipcore.so`. Sideload/cloud installer is not
   Play, so cloud real-device reproduces the redirect.
2. **TLS bootstrap:** hardcoded `ns.rec.net` + certificate pinning. DNS/VPN
   redirect to workers.dev fails Cloudflare SNI routing, cert hostname, and
   pinning. Own-domain cert cannot fix. PC works only via patch DLL
   config/hook; stock Android has no operator config seam.
3. **Tachyon stock key:** plaintext fallback gate implemented in
   tachyon-server, default OFF, self-test passed (simulated stock client
   approved, plaintext room/voice relay parity). Security warning:
   unauthenticated account-claim risk — keep gate OFF in prod until bound to
   matchmaking presence/join token. Login never reaches Tachyon anyway.
4. **2023/older dead for cross-play:** early-2023 Android is Photon-only
   (Tachyon/LiteNetLib/Netcode absent), PC 2026 rooms are Tachyon,
   matchmaking segregates builds (`crossBuildRefusal`, own-build instances),
   2026-saved rooms exceed 2023 scene persistence version. Nov-2023 already
   has PairIP, so no build is both re-signable and Tachyon-speaking.

### What already exists (do not redo blindly)

- **Companion v0.5.3** (`mobile/android`, debug-signed test APK): Play-first
  flow (game absent -> Install from Google Play, return auto-detects -> Play;
  sideloaded -> warning + fix steps), large-XAPK installer fixed
  (ZipFile/zip64, `.part`+size verify, resume/cache, `__MACOSX` skip, real
  1.44GB bundle test passed, 4 splits verified), VPN gate hardened
  (foreground service, fail-closed, Private DNS hostname detection/block,
  pre-warm). No PairIP/license bypass, no installer spoof.
- **Companion v0.5.4 diagnostics:** blocks sideload loop, shows
  installer/version/signature/splits, fallback never auto-launches. Not a
  launch fix.
- **Quest APK phone test kit:** same 2026032301, Tachyon present, no PairIP,
  re-sign OK — but XR pre-init/VrApi, Meta entitlement, VR rig/input, no 2D
  activity, 1.37GB OBB scoped-storage. Expected black/title/no input.
  Needs real ARM64 phone; emulator has no KVM and never booted — emulator
  testing is invalid here.
- **PC streaming stopgap (playable today, not native):** Steam Link fastest
  (~5 min), Sunshine+Moonlight best (~10 min), free/no card. PC runs Flux
  Rec, Android screen+touch/gamepad, same account/Rec Center/PC players
  seen. Host PC per player, not a public native release.
- **Cloud real device:** Firebase Device Streaming Spark 30 min/mo no card
  best controlled reproduction; Kobiton ~240 min existing; BrowserStack
  free 1 min/device dead, paid card dead. None fixes licence/TLS.
- **PC/iOS conversion dead:** IL2CPP native per-platform,
  Addressables/shaders/plugins target-baked, no Unity source in workspace.

### Exact next steps for the next AI

1. Owner checks Play -> Manage apps -> Not installed -> Rec Room Install
   button. Absent = Play route dead everywhere. If present: install from
   Play on own phone, companion VPN up before launch, capture login/TLS
   result (Play redirect vs TLS/login error decides fatality in practice).
2. Real ARM64 Android phone (USB or cloud): run Quest APK test script,
   capture screenshot/logcat first launch. Black vs flat title vs login
   decides Quest-phone rationality.
3. Only scalable native route: authorized non-PairIP phone flavour + hook
   (port runtime hook: Tachyon key swap, endpoint/TLS config). Source/flavour
   currently unavailable — obtaining it is the unblock, not more companion
   tweaks.
4. Clean-room client or PC streaming are the only playable Android routes
   today; streaming guide already delivered to owner.
5. Proof gate before any Android download publish: real-device login +
   same Rec Center instance with PC player seen moving/chat, screenshot/log.
   Until then: no Android button/download claiming playable.

### Owner rules that apply

- No card at all (incl. debit), no PayPal — never recommend card-gated routes.
- Judges by what he can open/see working; merged code != done.
- Same 2026 build everywhere; older only if cross-play proven.
- Companion updates must not force game re-download.
- No location/timezone mentions user-visible. Flux Rec public, Ripo Team.
- Secrets never in chat/commits; secure entry only.
