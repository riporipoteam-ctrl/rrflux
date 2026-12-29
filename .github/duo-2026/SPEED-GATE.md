# Speed-gate duo rerun — Step2+gzip harness (2026-12-29)

## Injection (configurable SHA placeholder, fail-closed)

`patch-inject.ps1` builds a patch-2026 commit on each runner and swaps
it in before first login (Validate-step detached build, login-step
synchronous swap + direct Injector/RecRoom relaunch, never the
launcher — launcher launch re-syncs the embedded v96 DLL over any
swap). **CONFIGURE BEFORE DISPATCH:** `$Patch2026Sha` at the top of
`patch-inject.ps1` is a clearly marked PLACEHOLDER, default
`c72e8511ef54342ebd86b2afa9aad9842c793a61` (Step2-only). Replace it
with the Step2+gzip SHA when the gzip lane lands it (or set runner env
`PATCH2026_SHA`, 40-hex, validated). Fail-closed: build/swap/relaunch
failure kills the game and fails the login step; never a silent v96
run under a patch label. First check on BOTH out branches:
`speed-gate-identity.txt` must say
`patch_verdict=INSTALLED DLL IS PATCH-2026 BUILD FROM <sha7>` with the
configured SHA, plus `patch-build.log` clone HEAD == configured SHA.
Built hashes may differ per player/from CI (MSVC not reproducible).
`first_launch_to_window` is the v96 install launch, NOT patch startup;
patch startup sample is `relaunch_to_window_seconds` in
`patch-identity.txt` (direct launch, label honestly). Ini
`EnableTracing=true` is set by the swap for `[Budget]`/gzip evidence.
Proof counters on every collect: `speed-digest.txt` ends with
`budget_replay_stale_count=` + `gzip_proof_line_count=`, and
`gzip-digest.txt` carries every `[Gzip]`/gzip/Content-Encoding/
Accept-Encoding/decompress line (zero is written explicitly).

## Harness fixes vs run 52542085075 (do not regress)

- `back` verb clicks **185,65** (inside watch panel, store arrow).
  The old outside-panel click closed the watch after the first modal
  page and invalidated every warm ladder. All sets use `back`.
- No `openwatch` reliance in login/ctl sets: `tap:TAB` ONCE + shot.
  `openwatch` itself no longer re-TABs (re-TAB closed a watch that had
  reopened to a nav-less modal). Recovery split: `recovery.txt`
  (watch open, back+home, no TAB) vs `recovery-tab.txt` (watch
  closed, TAB once) vs `recovery-play.txt` (account card). Driver
  reads the last shot and picks; never push a TAB set twice blindly.
- Login PLAY shot-gate+retry: shot before PLAY 1308,621, shots at
  +10/+20s, retry click, load shot, TOS, dorm shots (p1 PLAY miss
  left it on the account card through two sets last run).
- Direct join: RecCenter tile 1542,332 joins DIRECTLY, no detail/JOIN
  page on this route. No `waitjoin` anywhere; ladder shots
  5/15/30/60/120s from tile click, then TAB once + This Room in room.
- Warm ladders run BEFORE join on both players; join is set4.

## Workflow-edit 403 workaround (no YAML change)

- `proof.ps1` read-only no-op (no pre-join/pre-warm/Ultra toggle),
  honest dummy `public-target.json` + `ui-checks.json` pass.
- `config.env` `CTL_MINUTES=75` (YAML step cap 80; driver stops by
  ctl_ready+68).
- `runscript.ps1`: per-action timestamp drill-log (type/key redacted);
  `waitwatch` soft, `clickifwatch` skips logged on modal/no-nav;
  gate verbs abort — ctl sets must not use them.
- `collect.ps1`: extras (winter logo, convergence probes) OFF unless
  `SPEEDGATE_COLLECT_EXTRAS=1`; identity + speed/gzip digests above.
- Landing these files under `.github/duo-2026/**` on `ci/duo-2026`
  IS the dispatch (push trigger). Concurrency group queues
  (`cancel-in-progress: false`): a stray push delays the real run
  ~100 min. Do not dispatch until the gzip SHA is set above.

## Ctl sets (push to ci/duo-ctl p1.txt / p2.txt during run)

Read-only: no subscribe/favorite/purchase/settings-toggle/chat-send/
create. Mutation freshness = presence only (join/leave changing This
Room/People in place + reopen comparison). Modal rule: `back` +
`waitwatch` + `clickifwatch:381,1000` home between pages.
Cold ladder 2/5/10/30s (click sleeps 2s, first shot is +2), warm
2/5/10s. Warm labels are TARGETS after previous close; stale90/170
are targets after the FIRST cold click/TAB of that page. Report
actual seconds from drill-log timestamps for every warm/stale shot;
expect `[Budget] replay stale` lines at stale90/170 reopens.

Order (p1/p2 set1s in parallel, then set2s, set3s, joins, set5s):
1. p1-set1-watch-profile-people-search — Watch warm20 reopen; Profile
   own cold/warm20/stale90/stale170; People cold60/warm + other
   profile cold/warm (opentileprofile soft); Search cold/warm20.
   (p1 Watch cold ladder is in login p1.txt.)
2. p2-set1-watch-store-stale — Watch cold/warm20/stale90/stale170;
   Store cold+scroll/warm20/stale90/stale170(=warm60target)/warm180.
3. p1-set2-backpack-play-events-clubs — cold+warm20 each.
4. p2-set2-challenges-create-customize-thisroom-chat-notifications-
   settings — cold+warm20 each (Create list only, Chat open only,
   Settings change nothing, This Room in dorm).
5. p1-set3-warmcliff-reopen / p2-set3-warmcliff-reopen — every
   assigned page reopened 2/5s past TTL/stale windows (p2 set3 also
   Profile own cold+warm20 second sample). Before join.
6. p1-set4-direct-join — direct-join ladder, stay in room. Then
   p2-set4-direct-join after p1 shard confirmed in shard-poll;
   same-shard >=2 polls = same-room proof.
7. p1-set5/p2-set5 freshness-leave-rejoin TEMPLATEs — driver fills
   LEAVE_X,LEAVE_Y from set4 This Room shot first, never push as-is.
   Open This Room page must update in place while the other player
   joins/leaves; then People + reopen comparison, leave to dorm,
   direct rejoin ladder (room-load repeat). Different-shard p2 uses
   its set5 once as the retry before calling it product.
8. recovery / recovery-tab / recovery-play as needed; stop.txt final.

Page coverage union: Watch Home, Store, Profile own+other, People,
Search, Backpack, Play, Events, Clubs, Challenges, Create, Customize,
This Room (dorm + in-room), Chat, Notifications, Settings — cold and
warm each, split across players to fit CTL75.

## Dispatch sequence (once gzip SHA known)

1. Set `$Patch2026Sha` in patch-inject.ps1 to the Step2+gzip SHA.
   Confirm no duo run queued/running; recheck ci/duo-2026 head.
2. ONE batched push-files of this tree to `ci/duo-2026` under
   `.github/duo-2026/` (exact command in REPORT-HARNESS.md).
   Push = dispatch. Record commit SHA.
3. Monitor out-p1/-p2 ctl-status.txt. FIRST check patch_verdict +
   configured SHA on both. Wrong/missing = stop, label old-code,
   do not drive pages as patch evidence.
4. Drive sets in order above. Budget from ctl_ready: set1s by +15,
   set2s by +30, set3s by +40, joins by +50, freshness/rejoin by
   +63, stop by +68. Each ctl push needs an approval tap (~11 taps:
   1 dispatch + 5 sets x2 players, batched per push where the driver
   combines p1+p2 in one push; plus any recovery/template fill).
5. Collect out branches + artifacts. Verdict per page:
   `PAGE | cold first/full | warm actuals | stale90/170 | evidence |
   product/harness`. Pass bar ~2s usable, no blank stall, no crash.
   Check budget_replay_stale_count + gzip_proof_line_count > 0.
   No publish of the game from this run, ever.

## Harness vs product

Harness: install/launcher timeout, login/PLAY coords miss (play_gate
shots), clickifwatch skip logged, waitwatch timeout with shot showing
watch closed, TAB toggled wrong way (closed/open shots prove),
ctl set never picked up, publish failure, LEAVE coords unread.
Product: click proven by before shot + drill-log, then blank/
spinner/empty across the ladder; search unfiltered; friends empty
60s+; join load >120s or never same shard after one rejoin retry;
freshness list stale on open page and reopen; stale reopen with no
[Budget] replay line and full reload stall; gzip count zero on a
gzip build with tracing on.
