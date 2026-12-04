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

## Status (2026-12-04 15:20 CET) — START HERE
- **Live:** Tachyon **v20** (PR #141, main `70fd593`), deployed via `deploy-tachyon-cloud`. Relay Space + Workers deployed. `HF_TOKEN` secret works.
- **Works (proven on real clients in CI):** two players in the public Rec Center see each other (since v18);
  when a player leaves, the other client removes their avatar at once (v20, op 105 `[105][u64 clientId][mask 0]`, duo run 47333003573). Ghost-avatar bug FIXED.
- **Launcher:** redesigned UI shipped as **1.0.99** (PR #142, release `ripo-team-launcher-v1.0.99`, auto-updater picks it up).
- **BROKEN (user-reported 2026-12-04): voice chat does not work in-game.** This is the top priority now.
- All merged PRs: #140, #141, #142. Old PRs #11, #90 still open and unreviewed.

## Open work (in priority order)
1. **Voice chat broken (user report).** Players can't hear each other. Known facts:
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

## How to work here (rules from the user)
- Update this file (Status, Open work, Log) and `tachyon-server/STATUS.md` after every step, then push.
- Ask the user before merging to main or running `deploy-tachyon-cloud` (restarts the relay, kicks players).
- Never commit or paste the HF token. Use absolute dates.
- Tools: .NET 8 SDK (`dotnet-install.sh`), build `tachyon-server/src/TachyonServer/TachyonServer.csproj`.
  Match tests: `cd server && pnpm install --frozen-lockfile && cd apps/match && npx vitest run`.
- Real two-client test: dispatch `game-duo-2026.yml`, drive via branch `ci/duo-ctl` (`p1.txt`/`p2.txt`, verbs incl. `quit:`), read `ci/duo-2026-out-p1/p2` + `ctl-status.txt`.

## Log
- 2026-12-04 (Hark): v19 leave notification (ghost avatar) in `Program.cs`, DisconnectTimeout 15 s,
  STATUS.md v19 section, this HANDOFF.md. Pushed to PR #140 branch.

- 2026-12-04 13:20 CET — PR #140 merged (0d0bc65) and deployed (v19 live). Duo test 47327435409: both players in ^RecCenter 1000013; P2 killed → P1 threw in PlayerLeftData (op 105 proven = PlayerLeft, body too short), ghost stayed. v20 adds the mask byte (branch fix/v20-playerleft-mask). Added `quit` verb to .github/duo-2026/runscript.ps1. Next: merge+deploy v20, rerun leave test. Voice audio untestable in CI (no mic).
- 2026-12-04 13:50 CET — v20 merged (#141) + deployed; leave test passed (run 47333003573): P2 quits → P1's copy of P2 disappears. Ghost-avatar bug FIXED. Open: 'Expect all keys to be strings, Byte 252' error on leave; voice audio untested (CI has no mic).
- 2026-12-04 14:00 CET (Hark) — Launcher UI redesign shipped as **1.0.99** (PR #142, release `ripo-team-launcher-v1.0.99`). Dark night palette + Ripo sky-blue accent, GDI+ anti-aliased cards/buttons/scrims (`src/gui_aa.rs`, GDI fallback), full-height nav rail with status card, full-bleed Store/Library hero with big Play button, new progress view; setup/update windows dark too. Visual-only: flags, updater, install/launch logic untouched. Screenshot workflow `launcher-ui-screenshots.yml` added. Local Windows type-check trick: `cargo check --target x86_64-pc-windows-gnu` with zig as C compiler/linker.
- 2026-12-04 15:20 CET (Hark) — Handoff refresh for the next AI (user switching accounts). User reports **voice chat does not work**; made it Open work #1 with leads. Everything else above is merged and deployed.
