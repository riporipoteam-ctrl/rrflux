# Latest session (append to HANDOFF.md Log next time it is edited)

- 2026-12-06 11:35 CET — **v1.1.10 / themes v7 fully confirmed.**
  - Published: `ripo-team-launcher-v1.1.10` (release `e3edb7a`, 10:06 UTC).
  - Duo test run 47636446621 (10:21 UTC) against v1.1.10 — both P1 (Green) and P2 (Pink) passed login, TOS, dorm, Rec Center, all Watch tabs, Settings and Store. No crash.
  - **Orange bottom bar: FIXED.** P2 patch log: `BottomRow` col=`0.95,0.74,0.87` (Pink). Green equivalent confirmed in P1 log.
  - **Beige Home panel: FIXED.** P2 log: `BackgroundFill` (in `ImageTemplate`) col=`0.95,0.74,0.86` (Pink). The object is now themed, not skipped.
  - **Live theme-click crash: not reproduced.** P1 script clicked all 8 theme tiles in Settings. The client remained alive and subsequently reached Rec Center. The click coordinates are still estimates from a prior screenshot; a future run should confirm the tiles were actually hit by checking `settings_root_client.png`.
  - **Maker Pen chip lists: CONFIRMED LIVE.** `/api/CircuitChipLists/whiteglove1` returns 96 chip GUIDs; `whiteglove2` returns 7. Palette is no longer empty.
  - **Roomie Workers AI fallbacks: DEPLOYED.** `roomie-builtin.ts` covers chat (Llama 3.1 8B), STT (Whisper v3 turbo), TTS (Deepgram Aura, male), vision (Llama 3.2 11B Vision → LLaVA 1.5 7B). `AI` binding is in `wrangler.jsonc`. Not yet exercised from a live client.
  - **Image loading (img worker):** 8-second blob timeout, 30-day immutable cache-control, edge cache on canonical fallbacks with 1-hour miss memory, in-isolate LRU resize cache (16 MB). No further change this session.
  - **Logo:** aspect-preserved, padded to 0.86 of texture square, correct md5 and size in `main.rs`. Fixed in v1.1.8.

- **v7 theme changes (patch-2026 `0a96d5f`):** `NeutralizeBakedSurface` accepts orange/peach/beige baked art (sat >= 0.18, v >= 0.45, hue <= 0.16 or >= 0.97) in addition to near-white; names list adds `bottomrow`, `bottom row`, `imagetemplate`; `RecolorOne` resolves the tracked ORIGINAL colour so a live switch (Green → Pink) remaps from the original, not the previous theme colour.

- **Open items — exact reason each is blocked:**
  - **Roomie voice/vision from a live client:** TTS/STT/vision fallbacks are deployed and the `AI` binding is live, but no client session has tested them. If the vision model returns a 403, accept the Llama 3.2 Vision licence once in the Cloudflare dashboard (AI > Models > llama-3.2-11b-vision-instruct > Accept).
  - **Live Settings theme-click coordinates:** the 8 theme tile clicks in `p1.txt` use estimated x/y positions. Confirm by opening `ci/duo-2026-out-p1/shots/settings_root_client.png` and reading the actual tile centres.
  - **Slow thumbnail loading:** edge cache is live; remaining slow cases need a timed `FluxRec_Diagnostics_Player.log` pass. The P1 log from run 47636446621 shows `OnApplicationFocus False/True` only — no image timing data yet.
  - **RunTheBlock:** no room save/blob exists anywhere in rrflux, patch-2026 or Hugging Face. Cannot be restored without an external archive copy.
  - **PR #90 (Wire Roomie realtime bridge to RipoBot):** open since 2026-11-01. Blocked on a live RipoBot Space (the Space code is in `outputs/ripobot-space-publish` but was never pushed to Hugging Face) and a `ROOMIE_SERVICE_TOKEN` secret. Do NOT merge to `main` until those exist.

- 2026-12-06 10:45 CET — v1.1.10 / themes v7. patch-2026 PR #7 squash-merged to patch main as `0a96d5f`. PR #162 merged to rrflux main.
- 2026-12-06 00:52 CET — v1.1.9 merged (bded989, PR #161), themes v6.1.
- 2026-12-06 00:35 CET — v1.1.8 published 23:24 UTC (PR #160 squash ef45d5c): uncropped logo.
- 2026-12-06 00:10 CET — v1.1.7 published 23:05 UTC (themes v5, Maker Pen palette fix PR #158).
- 2026-12-05 22:20 CET — PR #157 (507002c), v1.1.6, themes v4. Root cause of duplicate v1.1.4/v1.1.5 build: submodule stuck at 9f1bd6f.
- 2026-12-05 17:15 CET — PR #155 (0440e60), v1.1.5.
- 2026-12-05 16:40 CET — Launcher build fixed PR #154 (a5c6d05). v1.1.4 published 15:58 UTC.
