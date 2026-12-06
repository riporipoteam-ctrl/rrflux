# Latest session (append to HANDOFF.md Log next time it is edited)

- 2026-12-06 10:45 CET — **v1.1.10 / themes v7.** patch-2026 PR #7 squash-merged to patch main as `0a96d5f`. rrflux `release/v1.1.10-themes-v7` points `game/patch-2026` at `0a96d5f`, launcher bumped to 1.1.10, PR #162. Merge only after `build-windows` is green; main then publishes `ripo-team-launcher-v1.1.10`.
  - v7 changes in `Themes.inc`: `NeutralizeBakedSurface` now accepts orange/peach/beige tinted baked art (sat >= 0.18, v >= 0.45, hue <= 0.16 or >= 0.97) as well as near-white; surface names add `bottomrow`, `bottom row`, `imagetemplate`; `RecolorOne` resolves the tracked ORIGINAL colour before neutralising, so a live switch (Green -> Pink) remaps from the original instead of from the previous theme colour.
- **v1.1.9 duo test result (run 47584645220, evidence on `ci/duo-2026-out-p1` / `-p2`):**
  - Login works for both players (account card, TOS, dorm, Rec Center all reached; `rc_*` shots are ~386 KB in-world frames).
  - Startup theme: Green (p1) and Pink (p2) each `recoloured 946 graphics (0 faults)`, `picked`.
  - The p1 script clicked all 8 theme tiles live in Settings (`theme_click_*` shots exist) and the client was still alive afterwards: the step fails the job if the process dies, and later Rec Center shots were taken. So the live-click path did not crash in CI on v1.1.9. Tile coordinates are still estimates; confirm from `settings_root_client.png` that the clicks landed on the tiles.
  - `BottomRow` and `BackgroundFill` in `ImageTemplate` are now themed (Green 0.74,0.95,0.80; Pink 0.95,0.74,0.87).
  - Skipped big images are all overlays/masks/canvases (Margin Safe Area, Cutout, Circle Mask, ImageFade, BootUICanvas, Switch Account window page) — correct to skip.
- Next: re-run the duo test with `launcher_tag=ripo-team-launcher-v1.1.10` (push to `ci/duo-v116-theme-test` after editing the workflow default) and compare the This Room / Maker Pen shots.

- 2026-12-06 00:52 CET — v1.1.9 merged (bded989, PR #161), themes v6.1: beige `BackgroundFill` no longer classed as a photo; `[Theme] skipped big image` logging.
- 2026-12-06 00:35 CET — v1.1.8 published 23:24 UTC (PR #160 squash ef45d5c): uncropped logo (aspect kept, padded at 0.86). patch-2026 PR #5 + #6 merged.
- v6 (`98d6229`) also matched PARENT name and `card`/`tile`; withdrawn because it would strip photo protection from room thumbnails inside panels named Background/Panel. Do not reintroduce parent matching without a themed Home screenshot.
- 2026-12-06 00:10 CET — v1.1.7 published 23:05 UTC (themes v5: one-row selector, fault-isolated RefreshSelection, pick bounds check).
- **Maker Pen palette fixed and verified live** (PR #158): `/api/CircuitChipLists/whiteglove1` returns 96 chip GUIDs, `whiteglove2` returns 7.
- Roomie: `server/apps/ai/src/roomie-builtin.ts` has Workers AI fallbacks on every path (chat Llama 3.1 8B, STT Whisper v3 turbo, TTS Deepgram Aura, vision Llama 3.2 11B Vision then LLaVA 1.5 7B). `wrangler.jsonc` binds `AI`. If vision errors, accept the Llama 3.2 Vision licence prompt once in the Cloudflare dashboard.

- **Still open, with reason:**
  - Slow thumbnail loading: edge cache from #150 is live; remaining slow paths need a Player.log timing pass.
  - RunTheBlock: no room save/blob anywhere in rrflux, patch-2026 or HF. Cannot be restored without an archive.
  - Roomie voice/vision: deployed, not exercised from a client.

- 2026-12-05 22:20 CET — PR #157 (507002c), v1.1.6, themes v4. Root cause of "v1.1.4/v1.1.5 looked the same": the rrflux submodule pointed at 9f1bd6f. Fixed.
- 2026-12-05 17:15 CET — PR #155 (0440e60), v1.1.5.
- 2026-12-05 16:40 CET — Launcher build fixed in PR #154 (a5c6d05). v1.1.4 published 15:58 UTC.
