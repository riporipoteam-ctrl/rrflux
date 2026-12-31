# Duo proof RERUN3 Dec31 2026 - Items-first (Backpack Recent empty, Items tab 1121,152), Roomie spawn/chat + ShareCamera photo, patch c8c74f6, CTL70. HOLD publish.
# Duo proof RERUN2 Dec31 2026 - same combined patch c8c74f6, CTL70 inside workflow ctl step timeout 80 (App cannot push workflows, 403 - timeout NOT raised), front-load: set1 join-early rendezvous, set2 Backpack Items explore, set3 Roomie spawn/chat/despawn, set4 ShareCamera photo, set5 speed pages if clock allows, stop. Stage2 every-page NOT first. HOLD client publish: proof only, no release.
# Duo proof Dec31 2026 - combined camera4K+speed-step5 patch c8c74f6, Roomie server fix live, CTL120, clickifwatch in-room predicate fix (nav R220), camera observe env hook (OBSERVE=0 normal run), stages 1-2-3(no stop)-4 Roomie-5 ShareCamera-stop. HOLD client publish: proof only, no release.
# Speed-gate duo rerun5 progression A/B Dec30 2026 — server coherent-zero progressionEvents fix LIVE (event/0 id0), same patch a2f5021, compare flood/api-n/join/pages vs rerun4 run 52762269473

# Speed-gate duo rerun2 — tightened harness (2026-12-29, after gzip run 52564457127)

## Why rerun2 differs (gzip run failure modes)
Idle approval gaps (10m + 14m cards) degraded both clients: p2 set2
invalid (dorm-reload/disconnect), p1 set3 black, join failed both,
set5 freshness/leave/rejoin never ran, Search never opened (clicked
1492,62 on Home = currency bar; SEARCH ROOMS exists only on
Play/Explore). Rerun2 fixes the drive, not the product:
- **Queue upfront / no idle:** 3 stages per player, all staged before
  dispatch. Driver pushes stage N+1 ~3 min after stage N push (runner
  poll cycle is ~15s, so stage N is captured), so the approval card
  for N+1 overlaps stage N execution. Never wait for a stage to finish
  before pushing the next. Total taps: dispatch + 3 ctl pushes.
- **Join early while healthy:** stage1 is join + freshness, before any
  page ladder. Pages (stage2, in-room watch) and warmcliff +
  leave/rejoin (stage3) follow.
- **State-check + recovery in-script:** every stage starts
  `statecheck` + `recoverwatch:45` + `statecheck`. Recovery (retry
  screen / account card / modal / watch-closed / black) is automatic
  and soft; driver never pushes a recovery set.
- **Shard rendezvous in-script:** `waitshard` polls MATCH_API every
  10s (YAML shard poll cannot run while a ctl set executes). p2 joins
  only after p1 is in a room instance; p1 holds This Room open while
  p2 arrives (freshness in-place), then reopen + People comparison.
- **Search coords fix:** Play nav -> Explore tab 468,65 ->
  `opensearch:60` polls watch-open + orange header 700,62 + cream
  SEARCH ROOMS button 1380,40/1600,85, only then clicks 1492,62 +
  field 700,155, type RecCenter + ENTER, Cancel 1645,157 to close.
  Predicate validated on Dec25 explore / gzip home / people /
  play-blank / store shots. Timeout = no click, harness label.

## Injection (new SHA required, fail-closed)
`patch-inject.ps1` `$Patch2026Sha` is the already-tested gzip SHA
49d5988 as a placeholder with a hard guard: dispatch on it throws.
Set the NEW patch-2026 SHA from lanes A/B before dispatch (prep
script in REPORT-RERUN2.md). First check on BOTH out branches at
ctl_ready: `patch_verdict=INSTALLED DLL IS PATCH-2026 BUILD FROM
<new-sha7>` + patch-build.log HEAD == new SHA. Wrong = stop, label
old-code, do not push stage1. Collect counters every publish:
`budget_replay_stale_count=` + `gzip_proof_line_count=` in
speed-digest.txt, gzip-digest.txt explicit zero if none. If lanes
A/B changed the gzip log tag, add it to collect.ps1 patterns before
dispatch. EnableTracing=true set by swap. No publish/release, ever.

## Stages (ctl/ copies; driver pushes ctl-push/stageN/p{1,2}.txt)
1. **Join+freshness (~10-12m):** p1 direct tile 1542,332 ladder
   5/15/30/60, waitshard mein, TAB, This Room cold, hold open
   waitshard same (p2 arrival in-place shots), reopen warm, People.
   p2 waitshard otherin (keepalive shots), join ladder, waitshard
   same, This Room cold/warm + leave-coords shots, People.
2. **Every page cold/warm (~22-26m, in-room watch):** p1 Watch warm,
   Profile own cold/warm/stale90/stale170, People cold60/warm +
   other profile cold/warm, Play cold/warm, Search cold/warm,
   Backpack/Events/Clubs cold/warm. p2 Watch cold/warm/stale90/170,
   Store cold+scroll/warm/stale90/170, Challenges/Create/Customize/
   Chat/Notifications/Settings cold/warm, Profile own cold/warm.
   Cold 2/5/10/30, warm 2/5 (stale 2/5/10); warm/stale labels are
   targets, actuals from drill-log. Location delta vs gzip dorm
   pages: in-room; label it in the report.
3. **Warmcliff+leave/rejoin+stop (~13-16m):** every assigned page
   reopened 2/5 (Search via Play/Explore again), This Room pre-leave,
   LEAVE click (driver-filled, below), dorm ladder, waitshard meout,
   This Room dorm cold/warm, rejoin tile ladder 5/15/30/60/120,
   waitshard mein, This Room rejoined, final statecheck, `#stop`
   in-file. No separate stop push.

Coverage union cold+warm+warmcliff: Watch Home, Store, Profile
own+other, People, Search, Backpack, Play, Events, Clubs,
Challenges, Create, Customize, This Room (in-room + dorm + rejoined),
Chat, Notifications, Settings. Join + rejoin + freshness in CTL75:
nominal total ~48m + 2 collect/publish boundaries; worst-case verb
timeouts (waitshard/opensearch/opentileprofile) still < 68m budget.

## Drive protocol (exact, no idle)
1. Dispatch push (tap 1). Record commit + run id.
2. On both ctl_ready publishes: verify patch_verdict new SHA both
   (fast, pre-staged check), then push stage1 p1+p2 in ONE push to
   ci/duo-ctl (tap 2). This is the only fresh-dorm idle; tap fast.
3. ~3 min after stage1 push lands: push stage2 (tap 3). Approval
   overlaps stage1. Do NOT wait for stage1 publish first.
4. When stage1 publish lands (during stage2): read LEAVE coords off
   p1/p2 This Room leave-coords shots, fill LEAVE_X,LEAVE_Y in
   ctl-push/stage3/p{1,2}.txt. If no leave button is readable, edit
   stage3 to click Home 381,1000 before the leave click and fill
   1542,332 (Dorm/Leave tile slot), label attempt; waitshard meout
   decides. Push stage3 (tap 4) as soon as filled — approval
   overlaps stage2 (~25m). Never push stage3 with placeholders.
5. No more pushes. Stage3 ends with #stop. Collect out branches +
   artifacts. Verdict per page: `PAGE | cold first/full | warm
   actuals | stale/warmcliff | evidence | product/harness`.
   Check budget_replay_stale_count + gzip_proof_line_count > 0.

## Harness vs product
Harness: identity mismatch, opensearch timeout (button never ready
while Play header shot shows it), clickifwatch skip, waitshard
unavailable_env, stage skipped (drillmark order), LEAVE unread.
Product: click proven by before shot + drill-log, then
blank/spinner/empty across ladder; search unfiltered; friends empty
60s+; join/rejoin >120s or never same shard; freshness stale on open
page and fresh on reopen; stale reopen full-reload stall; gzip
count zero on a gzip build with tracing on. Black/summer states:
statecheck lines timestamp degradation vs stage boundaries — if they
recur with no idle gaps, that is product, not drive.

## Rerun3 marker 2026-12-29
Redispatch of a2f5021 (PR #22) after Cloudflare Workers quota reset (00:00 UTC) or CMO auth parity, whichever first. Lane-E harness (shard CMO fallback, widened ini identity) included. Stages unchanged: stage1 join/freshness early, stage2 every page cold/warm, stage3 warmcliff leave/rejoin/stop. Publish only on full proof.

## Rerun4 marker 2026-12-30 14:35 CET
Fresh dispatch a2f5021, CF quota reset + CMO auth live, dorm-after-Play + every page, publish only proof.
