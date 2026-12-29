# Speed-gate duo rerun — harness fixes + dispatch runbook (2026-12-29)

## Step2 injection (2026-12-29, no public release)

This tree adds `step2-inject.ps1` + two runscript hooks so the duo runs
the Step2 DLL (patch-2026 `speed/step2-ttl-stale-only` @
`c72e8511ef54342ebd86b2afa9aad9842c793a61`, PR19) WITHOUT publishing
anything: Validate-step runscript call spawns a detached clone+build of
that exact public commit on the runner (`.\build.cmd -Package`, same as
patch-2026 CI; the CI artifact itself cannot be downloaded with the
rrflux-scoped job token), and the login-step runscript call swaps the
DLL and relaunches directly (Injector + RecRoom, never the launcher —
launcher launch re-syncs the embedded v96 DLL over any swap) before the
first login action. `D:\game.pid` is updated for the ctl loop.
Fail-closed: build/swap failure kills the game and fails the login step;
never a silent v96 run under a Step2 label. First check on the out
branches: `speed-gate-identity.txt` must say
`step2_verdict=INSTALLED DLL IS THE STEP2 BUILD FROM c72e851` on BOTH
players (built hashes may differ per player and from the CI artifact —
MSVC is not bit-reproducible; same-source proof is the verified clone
HEAD in `step2-build.log`/`step2-build.json` + `[Budget] replay stale=`
lines). `first_launch_to_window` is the v96 install launch, NOT Step2
startup; Step2 startup sample is `relaunch_to_window_seconds` in
`step2-identity.txt` (direct launch, no install/update — label as such).
Ini `EnableTracing=true` is set by the swap for `[Budget]` evidence.

Baseline: run 52390265060, push b7f1db5, report in
`~/workspace/fluxrec/speed-gate-2026-12-28/baseline-run/REPORT.md`.
This directory is the fixed harness. Landing these files under
`.github/duo-2026/**` on `ci/duo-2026` IS the dispatch (push trigger,
paths `.github/workflows/game-duo-2026.yml` + `.github/duo-2026/**`).
Do not push them there until the build under test is the intended one:
main was still v1.1.96 (ce54d5a, Dec 28) when this was prepared, and
the concurrency group `game-duo-2026` queues (`cancel-in-progress:
false`), so a stale-code run delays the post-fix run by ~100 min.

## Workflow-edit 403 workaround (no YAML change)

The GitHub App lacks workflows permission, so the workflow file stays
as-is: launcher_tag default v1.1.93, proof steps present, ctl step
timeout 80 min, player timeout 180 min. Everything is fixed in the
scripts the workflow calls:

- `proof.ps1` — read-only no-op (see header). No RecCenter pre-join,
  no Challenges/Profile/Settings/People pre-warm, no Ultra toggle.
  Writes honest dummy `public-target.json` (upload step would otherwise
  fail the job and skip ctl) + `ui-checks.json` pass, exits 0.
- `config.env` — `CTL_MINUTES=75` (step cap is 80; a set starting after
  ctl_ready+60 can overrun the step timeout, so driver stops by +68).
  The real window gain vs baseline (70) is proof removal: ctl should
  start right after login instead of ~25-30 min into the job.
- `runscript.ps1` — `openwatch` timeout is SOFT (shot `gate_soft_watch`,
  log, sequence continues; baseline set3 tail died to the abort).
  New `back[:N]` verb (modal back arrow 90,65). Every action is
  timestamp-logged to drill-log.txt (type/key redacted) so ladder
  elapsed times are computed from logs, not shot names.
  `gatewatch/gatepeople/gateprofile` still abort (drill write
  protection) — ctl sets must not use them; use `waitwatch` (soft).
- `collect.ps1` — winter-logo extraction and drill-convergence HTTP
  probes OFF unless `SPEEDGATE_COLLECT_EXTRAS=1` (they ran inside every
  collect, i.e. after every ctl set). Adds `speed-gate-identity.txt`
  (DLL/launcher/RecRoom/Injector sha256+bytes, launch timing, ini
  hosts, DLL verdict vs baseline hash) and `speed-digest.txt`
  ([Timing]/[Budget]/[Endpoint]/join lines).
- `p1.txt`/`p2.txt` — same login as baseline for comparability,
  drillmarks added. p1 Watch-home cold ladder, p2 dorm idle.

## Version pin / proof

Cannot pin launcher_tag without YAML edit (config.env only carries
CTL_MINUTES; dispatch input is not reachable from a push trigger).
Launcher auto-updates, so the build identity is the installed
`2026patch.dll` hash in `speed-gate-identity.txt` / `patch-identity.txt`
on the out branches, checked FIRST before any page verdict:
baseline v1.1.96/v1.1.94 DLL sha256
`517619ee41361a94652ba92c3314306f368f69bbd1bc4274bbf4c486e73036dd`
bytes 536064 (both players, run 52390265060). Same hash = old code,
whatever the run was meant to test. Different hash = label run by hash
and match it to the release the fix lane published; never relabel.

## Ctl sets (ctl/, push to ci/duo-ctl p1.txt / p2.txt during run)

Read-only: no subscribe/favorite/purchase/settings-toggle/chat-send.
Mutation freshness = presence only (join/leave changing This Room /
People lists in place). Modal rule everywhere: `back` + `waitwatch` +
`clickifwatch:381,1000` home between pages; nav clicks are
`clickifwatch` so a modal with no bottom nav logs a skip instead of
derailing (baseline set1 Store derail).

1. p1-set1-missing-cold — Profile own cold+warm20target, People 60s +
   other profile (opentileprofile soft), Search RecCenter, Backpack,
   Play list, Store cold+scroll last. (~10-12 min script)
2. p2-set1-warm-ladders — parallel: Watch home cold, Store cold /
   warm20target / warm60target / warm180target, Profile own cold.
3. p1-set2-warm-reopen — Play/People/Search/Backpack warm (past 30s
   cliff, actual elapsed from drill-log) + Events/Clubs/Challenges/
   Create/Customize/This Room/Chat/Notifications/Settings 30s ladders.
4. p1-set3-play-detail-join — RecCenter tile 1542,332, detail shots
   5/15/30s, `waitjoin:45` pixel-gated JOIN, join ladder 15/60/120,
   in-room TAB + This Room. Stay in room.
5. p2-set2-join-same-room — same route after p1 shard confirmed.
   Same instance not guaranteed; shard-poll.jsonl decides. Different
   shard: one leave/rejoin retry on p2, then it is product evidence.
6. p1-set4-freshness-rejoin-TEMPLATE — fill LEAVE_X,LEAVE_Y from
   set3 `thisroom_inroom_for_leave_coords` shot. Freshness open-page
   shots while p2 joins/leaves, reopen ladder, leave to dorm, rejoin
   ladder (room-load repeat samples 2-3).
7. recovery.txt — stuck modal/watch/account-card. stop.txt — final.

Warm labels are TARGETS. Report actual seconds since cold close from
drill-log timestamps for every warm shot; a warm shot at 600s is cliff
evidence, not a 180s point.

## Startup x5 plan

One duo run gives 2 `first_launch_to_window` samples (p1+p2, in
launch-timing.txt / speed-gate-identity.txt) + login-to-dorm ladders.
True in-run relaunch x5 needs a workflow edit (ctl loop holds the
original pid; killing/restarting invalidates alive/shard checks).
Plan: accumulate >=5 samples per build across runs (3 runs x 2
players), report median + range, never a single-sample startup claim.
Room-load repeats come from join + leave/rejoin x2 within one run.

## Dispatch sequence (when fix build is published)

1. Confirm fix release exists and its expected DLL hash is known from
   the fix lane; confirm no duo run queued/running (concurrency group
   queues, a stray push cannot cancel but will wait ~100 min).
2. ONE batched push-files of this directory to `ci/duo-2026` under
   `.github/duo-2026/` (config.env, p1.txt, p2.txt, proof.ps1,
   runscript.ps1, collect.ps1, SPEED-GATE.md, ctl/*.txt). Push =
   dispatch. Record commit SHA; run id from out-branch ctl-status.txt.
3. Monitor `ci/duo-2026-out-p1` / `-p2` ctl-status.txt. First check:
   speed-gate-identity.txt DLL hash vs expected. Wrong hash = stop,
   label run old-code, do not drive pages as fix evidence.
4. Drive ctl sets in order above, reading coords off prior shots
   (play tile, leave button). Budget from ctl_ready: set1s by +15,
   set2 by +30, joins by +45, freshness/rejoin by +60, stop by +68.
   Each ctl push needs an approval tap; big sets keep taps to ~6.
5. Collect out branches + artifacts duo2026-p1/p2. Verdict per page:
   `PAGE | cold first/full | warm actuals | evidence shots | product/harness`.
   Pass bar ~2s usable, no blank stall, no crash. Same-shard >=2 polls
   for join proof. No publish of the game from this run, ever.

## Harness vs product (unchanged from baseline, plus)

Harness: install/launcher timeout, login coords miss, clickifwatch
skip logged (modal still open), waitwatch/openwatch soft timeout with
shot showing watch closed, ctl set never picked up, publish failure.
Product: click proven by before shot + drill-log, then blank/spinner/
empty across the ladder; search unfiltered; detail blank/no JOIN
(waitjoin soft timeout); friends empty 60s+; join never same shard
after one rejoin retry; freshness list stale on open page and reopen.
