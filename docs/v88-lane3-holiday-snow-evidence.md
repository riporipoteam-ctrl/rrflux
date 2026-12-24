# v88 Lane 3 — Holiday / snow Rec Center: evidence and what shipped in-branch

Date: 2026-12-24. Branch: `feat/v88-lane3-holiday-snow` (local commit, not pushed).

## Verdict

There is **no holiday/winter Rec Center scene in the 2026 build** to switch
on, and no config flag that decorates the Rec Center. The decorated Rec
Center (Christmas 2021 winter variant; Dec 2025 "WELCOME TO WINTER
WONDERLAND" lobby) was seasonal **build content** in those December
clients, stripped from the March 2026 build. What other revivals can show
is either an older/seasonal build, their own game (e.g. Rec Room: A New
Semester's planned Dec 1 Rec Center event), or an authored room — the
original `^WinterWonderland` / `^RecHolidayMarket` itself was an authored
UGC room with Holiday Market + WinterFest subrooms and creator shops, not
a Rec Center scene variant.

## Searched locations (exact)

- iOS `RecRoom_2026032301.ipa` and Quest `RecRoomQuest.apk`
  `globalgamemanagers(.assets)`: 91 `.unity` scene paths, exactly one Rec
  Center scene (`Assets/Activities/LockerRoom/Scenes/reccenter.unity`),
  zero winter/holiday/christmas scenes, zero `HolidayRecCenter`,
  `ChristmasRecCenter`, `RecHolidayMarket`, `WinterWonderland`,
  `HolidayMarket` strings.
- iOS `Data/Raw/aa/catalog.bin` (2,530,495 B) and Android
  `UnityStreamingAssetsPack.apk` `assets/aa/catalog.bin` (2,530,682 B)
  Addressables catalogs: zero entries for all five names above; zero
  `holiday`/`christmas`; `winter` only as item skins + UI gradient assets;
  `snow` only as snowball/snowman consumables. No dormant seasonal bundle.
- Android `UnityDataAssetPack.apk` / Quest base APK entry listings: no
  holiday/winter/christmas/snow/reccenter/addressables-named entries
  (Quest base carries only `level0`; scene list comes from
  globalgamemanagers above).
- Server configs (`gameconfigs-v1-all.json`, `...-2025.json`): only
  `Growth.DeepLinks` `recroom://winterwonderland` → room
  `RecHolidayMarket`, plus the already-live `RRUI.WinterWonderlandActive`
  snow-UI flag appended in `server/apps/api/src/routes/config.ts`. No
  seasonal-variant/decoration key.
- Repo room seeds (`ImportRooms.json`, migrations 0029/0030):
  RecHolidayMarket was a bare RecCenter-scene clone with no save — hence
  no snow. Authored saves that do exist: SkiLodgeTemplate (snow lodge +
  slopes, MakerRoom scene), ChillCozyClubhouse, templates (0023).

## Closest real equivalent built (this branch)

Migration `0032_holiday_snow_market.sql` + matching `ImportRooms.json`
seed + integration test:

- RecHolidayMarket entry subroom 5200 "HolidayMarket": MakerRoom sandbox
  scene (`a75f7547-79eb-47c6-8986-6767abcb4f92`) with the authored snow
  save cloned by reference from SkiLodgeTemplate (scene blob
  `2026-09-20/d0ac68ad-6c4a-4783-a3b3-0965a84a03ca`, hash
  `aU/uJ4Fod+qxOJH794lhCG/w6Gm3qTLdhY6sF2xYKBE=`, room blob
  `2026-09-20/7ee6e468-4a4e-42e9-b592-98e1357c128c`, PersistenceVersion
  227) — the same mechanism as the original WinterWonderland room.
- Second subroom 5201 "RecCenter": the RecCenter scene
  (`cbad71af-0831-44d8-b8ef-69edafa841f6`), plain, next door.
- Description + `winter`/`holiday`/`hangout` tags updated honestly
  (snow-covered ski lodge market, not a fake "snow Rec Center scene").
- Server-side only: identical on Windows/Quest/iOS, no client patch, no
  extra per-player requests beyond the standard saved-room blob download.

Not done / not claimed: applying the lodge save onto the RecCenter scene
itself (authored on the empty MakerRoom base; overlaying it on RecCenter
geometry is unproven and would intersect/spawn-clip), and any in-game
screenshot — that needs the migration deployed and a client joining
`^RecHolidayMarket` / `recroom://winterwonderland`.

## Verification

- Migration applied twice against a simulated prod-shaped SQLite DB:
  idempotent, entry subroom points at the snow save, RecCenter subroom
  present, tags present.
- Rooms integration test `RecHolidayMarket enters the authored snow
  save, Rec Center next door (v88 lane 3)`: passed (1 passed, 147
  skipped by name filter; node_modules borrowed from the lane-2 worktree
  at the same origin/main base, symlinks removed before commit).

## Consults

- Tony (Gemini Helium `--xhigh`): Helium unavailable (HTTP 503), answered
  by fallback `gemini-flash-latest`. Ranked room-save overlay first.
- Tim (Gemini Hydrogen): Hydrogen unavailable (503), Flash timed out,
  answered by fallback `gemini-flash-lite-latest`. Same ranking; called a
  hidden native holiday scene in modern builds implausible.
