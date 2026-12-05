# Latest session (append to HANDOFF.md Log next time it is edited)

- 2026-12-06 00:52 CET — **v1.1.9 MERGED to main (bded989, PR #161) while build-windows was GREEN** (run 47583886255, check success before merge). Carries patch-2026 `941010c` (themes v6.1). The release job publishes `ripo-team-launcher-v1.1.9` automatically ~5 min after merge; at merge time the latest published tag was still v1.1.8, so confirm the v1.1.9 release asset exists before telling players it is live.
  - v6.1 fix in this build: the beige `BackgroundFill` Home/Watch panel is no longer classed as a photo, so it finally takes the theme colour. Plus `[Theme] skipped big image '<name>' WxH` logging for any surface still left untinted.
- **Themes live-click test wired** on `ci/duo-v116-theme-test` (commit ce4e69f). The workflow now defaults `launcher_tag=ripo-team-launcher-v1.1.9`, waits up to 15 min for the release asset to finish publishing, seeds Green (p1) / Pink (p2), and the p1/p2 scripts now walk the in-game Watch nav and open **Settings** and every Watch tab, taking a themed screenshot at each. It fails the job if the client dies during the themed session, and prints a `[Theme]` log summary to the job summary. Evidence force-pushes to `ci/duo-2026-out-p1` / `-p2`.
  - IMPORTANT: only the HOME nav coordinate (381,1020) is verified. The other bottom-nav x values in p1.txt/p2.txt (This Room ~1207, Settings ~1641, Store ~930, People ~1068, all y=1020) are ESTIMATES scaled from a player screenshot of the bottom bar. After the first run, open the `*_client.png` shots on `ci/duo-2026-out-p1`, read the true tab centres, and correct the coords in one commit. This is the only step still needing a human eye.
  - This test uses `theme.txt` seeding (startup path). It does NOT yet click a theme tile inside Settings > Visuals to reproduce the live-switch crash; wire that once the Settings page coords are confirmed from this run's `settings_root_client.png`.

- 2026-12-06 00:35 CET — v1.1.8 published 23:24 UTC (PR #160 squash ef45d5c): uncropped logo (aspect kept, padded at 0.86). patch-2026 PR #5 + #6 merged (themes v5, then v6.1 on patch-2026/main).
- v6 (`98d6229`) also matched PARENT name and `card`/`tile`; withdrawn before release because it would strip photo protection from room thumbnails inside panels named Background/Panel. Do not reintroduce parent matching without a themed Home screenshot.

- 2026-12-06 00:10 CET — v1.1.7 published 23:05 UTC (themes v5: one-row selector, fault-isolated RefreshSelection, pick bounds check).
- **Maker Pen palette fixed and verified live** (PR #158): `/api/CircuitChipLists/whiteglove1` returns 96 chip GUIDs, `whiteglove2` returns 7. Empty list meant "no chip allowed". Not yet confirmed in a 2026 client screenshot (the new duo test's `tap:e` Maker Pen capture can confirm it).
- Roomie: `server/apps/ai/src/roomie-builtin.ts` has Workers AI fallbacks on every path (chat Llama 3.1 8B, STT Whisper v3 turbo, TTS Deepgram Aura, vision Llama 3.2 11B Vision then LLaVA 1.5 7B). `wrangler.jsonc` binds `AI`. Deployed on merge of #156. Unverified end to end; if vision errors, accept the Llama 3.2 Vision licence prompt once in the Cloudflare dashboard.

- **Still open, with reason:**
  - Live theme click crash (Pink/Green in Settings > Visuals): startup path is stable (946 graphics / 0 faults). The new duo test gets a themed client into Settings so the crash can finally be reproduced; next add an actual theme-tile click there.
  - Orange Room-screen header/footer and Maker Pen bars: shape rule (w >= 780) shipped since v4; the new per-tab themed screenshots will show whether it catches them, and `[Theme] skipped big image` names any it misses.
  - Logo crop: fixed in v1.1.8; confirm on the next login/loading shot.
  - Slow thumbnail loading: edge cache from #150 is live; remaining slow paths need a Player.log timing pass.
  - RunTheBlock: no room save/blob anywhere in rrflux, patch-2026 or HF. Cannot be restored without an archive.

- 2026-12-05 22:20 CET — PR #157 (507002c), v1.1.6, themes v4. Root cause of "v1.1.4/v1.1.5 looked the same": the rrflux submodule pointed at 9f1bd6f; v4 sat on patch-2026 `feat/themes-native` and never reached a build. Fixed.
- 2026-12-05 17:15 CET — PR #155 (0440e60), v1.1.5. Its patch pointer (9f1bd6f) only had the name-gated v3 surface swap.
- 2026-12-05 16:40 CET — Launcher build fixed in PR #154 (a5c6d05): checksum placeholders + `spawn_server` arity. v1.1.4 published 15:58 UTC.
