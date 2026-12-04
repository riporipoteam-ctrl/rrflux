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

## Status (2026-12-04)
- Two real clients together in the public Rec Center: **works** since v18 (13+ min, both avatars visible).
- PR #140 (`feat/rec-center-duo-relay-fallback`, draft): v17+v18+v19, no dead playit fallback,
  rolling Pinggy tunnels, duo test. No PR CI exists for these paths; match tests run locally.

## Open work (in priority order)
1. **Merge PR #140** (restarts the relay ~1 min) then run `deploy-tachyon-cloud` so v19 is live.
2. **Prove v19 leave fix** with a duo run: P2 leaves Rec Center → P1 should lose P2's avatar at once.
   If P1 logs `unknown server message code` for 105, set `TACHYON_LEAVE_NOTIFY=off` and find the real op.
3. Master migration when the master leaves (v19 sends 102 mask 1) — unproven on real clients.
4. 3 pre-existing failing match tests on main (dorm-build / LoginLock / openapi).
5. `tachyon-server/selftest/run-selftest.sh` is stale (greps `build=v8`, test client missing) — rebuild or delete.
6. Pinggy free tunnels expire; rolling overlap is in place but long sessions past several hours are untested.
7. Open old PRs #11 and #90 — check if still wanted or close.

## Log
- 2026-12-04 (Hark): v19 leave notification (ghost avatar) in `Program.cs`, DisconnectTimeout 15 s,
  STATUS.md v19 section, this HANDOFF.md. Pushed to PR #140 branch.

- 2026-12-04 13:20 CET — PR #140 merged (0d0bc65) and deployed (v19 live). Duo test 47327435409: both players in ^RecCenter 1000013; P2 killed → P1 threw in PlayerLeftData (op 105 proven = PlayerLeft, body too short), ghost stayed. v20 adds the mask byte (branch fix/v20-playerleft-mask). Added `quit` verb to .github/duo-2026/runscript.ps1. Next: merge+deploy v20, rerun leave test. Voice audio untestable in CI (no mic).
- 2026-12-04 13:50 CET — v20 merged (#141) + deployed; leave test passed (run 47333003573): P2 quits → P1's copy of P2 disappears. Ghost-avatar bug FIXED. Open: 'Expect all keys to be strings, Byte 252' error on leave; voice audio untested (CI has no mic).
- 2026-12-04 14:00 CET (Hark) — Launcher UI redesign shipped as **1.0.99** (PR #142, release `ripo-team-launcher-v1.0.99`). Dark night palette + Ripo sky-blue accent, GDI+ anti-aliased cards/buttons/scrims (`src/gui_aa.rs`, GDI fallback), full-height nav rail with status card, full-bleed Store/Library hero with big Play button, new progress view; setup/update windows dark too. Visual-only: flags, updater, install/launch logic untouched. Screenshot workflow `launcher-ui-screenshots.yml` added. Local Windows type-check trick: `cargo check --target x86_64-pc-windows-gnu` with zig as C compiler/linker.
