# Flux Rec — STATUS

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
