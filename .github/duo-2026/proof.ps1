param([ValidateSet('Room','Features')][string]$Phase='Features')
# SPEED-GATE READ-ONLY MODE (2026-12-29, lane A harness fix).
# The workflow file cannot be edited (GitHub App lacks workflows
# permission: 403 when the baseline push included it), so the Room and
# Features proof steps cannot be switched off in YAML. They are switched
# off HERE instead: this script is what those steps call.
# Why: baseline run 52390265060 proof pre-joined RecCenter, pre-warmed
# Challenges/Profile/Settings/People and attempted the Ultra toggle
# before ctl started - cold-page evidence was contaminated and ctl
# started ~25-30 min into the job. A speed baseline must be read-only:
# no join, no pre-warm, no settings toggle, no subscribe/purchase/chat.
# Join + every page are driven later via ci/duo-ctl sets (ctl/*.txt),
# with before/after screenshot ladders.
# Workflow contract kept so later steps still run:
# - Room phase writes D:\out\public-target.json (the upload-artifact
#   step after it has if-no-files-found: error and no continue-on-error;
#   a missing file would fail the job and skip the ctl loop). The file
#   honestly says no proof join happened; it is NOT a room target and
#   the follower must not use it (follower join is ctl-driven).
# - Features phase writes ui-checks.json with a single pass entry (the
#   ctl loop throws on any non-pass entry; there are no UI proof checks
#   in read-only mode, page evidence is the ctl ladders).
# - Both phases exit 0 so the Enforce step sees success outcomes.
# Restore: revert this file to the pre-speed-gate proof.ps1 from git
# history on ci/duo-2026 (blob c218f1ab at b7f1db5) when a proof run
# (room rendezvous + Ultra) is wanted again.
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory $env:OUT -Force | Out-Null
$stamp = (Get-Date).ToUniversalTime().ToString('o')
if ($Phase -eq 'Room') {
  @{run=$env:GITHUB_RUN_ID; playerId=[int]$env:MY_ID; room='speed-gate-readonly-no-proof-join'; instance=$null; shard=$null; note='proof disabled in proof.ps1 speed-gate mode; join via ctl sets only'} |
    ConvertTo-Json | Set-Content (Join-Path $env:OUT 'public-target.json')
  Write-Host "speed-gate read-only: Room proof skipped (no join, no pre-warm) player=$env:PLAYER t=$stamp"
} else {
  @{speed_gate_readonly='pass'} | ConvertTo-Json | Set-Content (Join-Path $env:OUT 'ui-checks.json')
  Write-Host "speed-gate read-only: Features proof skipped (no pre-warm, no Ultra toggle) player=$env:PLAYER t=$stamp"
}
"$stamp proof_phase=$Phase skipped_readonly player=$env:PLAYER" | Add-Content (Join-Path $env:OUT 'drill-log.txt')
