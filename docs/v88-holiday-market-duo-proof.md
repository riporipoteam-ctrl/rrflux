# v88 Lane 2 — RecHolidayMarket join proof (ready to fire)

Status at commit time: fix is local on `fix/v88-holiday-market-detail`, NOT
pushed/deployed (coordinator batches v88). Cloudflare quota was blown on
2026-12-24, so no duo run was triggered from this lane: a run now would burn
prod quota and the detail fetch would fail for quota reasons, proving nothing.
Fire this only after (a) v88 is deployed incl. rooms migration 0031 + img
worker with the bundled `RecHolidayMarket.jpg`, and (b) quota has reset.

## Diagnosis recap
Seeded RoomId 47 blob is field-identical in shape to RecCenter/Bowling
(Accessibility 1, PublishState 0, IsRRO true, Supports* true, MaxPlayers 12,
PromoImages [], LoadScreens []); `GET /rooms/:id` hydrates SubRooms/Tags/Stats
identically. Real divergence was `ImageName: RecCenter.jpg` (REC CENTER art on
tile + detail hero) — fixed to bundled holiday art cropped from the existing
North Pole FM master. The blank/no-JOIN detail screenshot matches the client's
slow detail load (Bowling detail in duo: blank at +15s/+75s, title ~+135s,
JOIN ~+175s) compounded by blown quota. Waits below are sized for that.

## Trigger (same mechanics as RERUN-PREPARED.md, 2026-12-24)
1. Pre-seed branch `ci/duo-ctl` with a placeholder `p1.txt` BEFORE the run
   (ctl loop hashes the existing file as baseline; later changes execute).
2. One commit on `ci/duo-2026` touching only `.github/duo-2026/p1.txt`,
   `p2.txt` (idle), `config.env` (`CTL_MINUTES=25`). Never modify
   `.github/workflows/*`. No further pushes to `ci/duo-2026` while live
   (concurrency cancel-in-progress); drive via `ci/duo-ctl`.
3. p1 tail:
   ```
   click:537,1008
   wait:20
   shot:play_menu
   click:468,65
   wait:15
   shot:explore_menu
   ```
4. Ctl set 1 — measure the search field from `explore_menu`, then:
   ```
   click:<search-field-x>,<search-field-y>
   wait:3
   type:RecHolidayMarket
   wait:5
   shot:search_typed
   key:{ENTER}
   wait:30
   shot:search_results
   ```
   PASS CHECK: single RecHolidayMarket tile with the HOLIDAY thumbnail
   (tree/gingerbread lobby), not REC CENTER art. Tile centre measured
   408,408 in run3 (2026-12-24) — re-measure from the shot, do not assume.
5. Ctl set 2 — open detail and WAIT for the slow load:
   ```
   click:408,408
   wait:3
   click:408,408
   wait:90
   shot:room_detail
   wait:120
   shot:room_detail_loaded
   ```
   PASS CHECK: title RecHolidayMarket, description, holiday hero image and
   JOIN PUBLIC ROOM visible. If still blank at +210s, wait another 120s and
   shot again before declaring failure; check quota state first.
6. Ctl set 3 — join (JOIN PUBLIC ROOM centre measured 497,714 on Bowling
   detail; re-measure from `room_detail_loaded`):
   ```
   click:497,714
   wait:60
   shot:holiday_join_60
   wait:60
   shot:holiday_room
   look:300,0
   wait:5
   shot:holiday_room_look
   tap:TAB
   wait:20
   shot:snow_watch_in_room
   tap:TAB
   wait:10
   shot:holiday_room_final
   #stop
   ```
   PASS CHECK: in-room scene (RecCenter scene GUID reused by design) with
   snow UI; THIS ROOM shows RecHolidayMarket. That shot is the join proof.
