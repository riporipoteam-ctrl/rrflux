# Duo first-launch gate repair (v1.1.27)

The connected OAuth credential cannot update `.github/workflows` (missing
`workflow` scope). `game-duo-2026.workflow` is the exact replacement for
`.github/workflows/game-duo-2026.yml`; it passes actionlint 1.7.7.

With a workflow-capable GitHub credential:

1. Check out `comma/0406178816`.
2. Copy `.github/duo-2026/game-duo-2026.workflow` to `.github/workflows/game-duo-2026.yml`.
3. Set repository Actions secret `DUO_PASSWORD` to the shared tester password.
   Do not pass passwords as workflow inputs or put them in command files.
4. Commit and push the replacement on that branch.
5. Run:

   ```sh
   gh workflow run game-duo-2026.yml -R riporipoteam-ctrl/rrflux --ref comma/0406178816 -f launcher_tag=ripo-team-launcher-v1.1.27 -f ctl_minutes=10
   ```

Watch both player jobs. Download both `duo2026-p1` and `duo2026-p2` artifacts,
and inspect every screenshot. Output is also published to
`ci/duo-2026-out-p1` and `ci/duo-2026-out-p2`.
The coordinate scripts are capture attempts, not assertions about screenshot
contents. Use `ci/duo-ctl` controls to correct navigation if needed. Verify Rec
Center/shared-room timing, profile without Get Report Card, Challenges with
Daily selected and no Limited Time, Settings > Visuals, and watch Official.
A successful shard rendezvous alone does not prove those five UI requirements.

## Confirmed failures

Source: GitHub Actions job logs, not scratch notes.

- Take 32, run 49834553624, job 153551391546, log line 416 at
  2026-12-16T15:36:49.4397660Z: `Cannot find path 'D:\FluxRec\2026patch.ini' because it does not exist.`
- Take 33, run 49845131366, job 153589052516, line 416 at
  2026-12-16T16:25:08.3066093Z: same missing-config error.
- Take 34, run 49848355624, job 153600552986, line 404 at
  2026-12-16T16:39:02.8557513Z: same missing-config error.
- Take 35, run 49849859542, job 153605956289, line 441 at
  2026-12-16T16:45:51.0450127Z: `[SC] EnumQueryServicesStatus:OpenService FAILED 1060:`;
  line 448: `Process completed with exit code 1.`

All failures are in `Verify install`; launcher install succeeds and subsequent
launch/UI steps are skipped. The setup log says `[silent] DONE — launcher
installed; game downloads on first launch.` The source at release
`ripo-team-launcher-v1.1.27` confirms this in `run_silent_install` and the
first-install path in `launcher::run_launcher`.

The old native `sc.exe` status leaked through PowerShell's LASTEXITCODE and
failed the step even after take 35 supplied a placeholder INI. The repair
verifies only launcher presence/hash before launch and game files after the
window appears; the service query becomes a nonfatal Get-Service diagnostic.

The replacement pins the supplied v1.1.27 size and SHA-256, removes config
launch-tag/directory overrides, allows 50 minutes for first launch, collects
failure screenshots/logs, records launch timing, and fails a run without a
shared live shard. Passwords come only from the repo secret and type/key
commands are redacted from UI-driver logs. Other workflows are untouched.

No repaired Windows run has executed. Dispatch access works, but workflow-file
push is rejected by OAuth scope. Capability probe run 49869791843 picked up
the old workflow definition and was cancelled before either player ran; it
produced no screenshots. Do not treat it as v1.1.27 proof.
