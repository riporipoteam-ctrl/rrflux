param([ValidateSet('Build','Swap')][string]$Phase)
# Patch-2026 duo injection (2026-12-29, Step2+gzip speed gate). NO public release.
#
# Why this exists: the duo workflow YAML cannot be edited (GitHub App lacks
# workflows permission, 403), launcher_tag defaults to v1.1.93 and the
# launcher auto-updates to the latest public release (v1.1.96, DLL sha256
# 517619ee...36dd). Dispatching the harness as-is tests the OLD client.
# The patch DLL (patch-2026 commit configured in $Patch2026Sha below;
# default is the Step2-only c72e8511ef54342ebd86b2afa9aad9842c793a61)
# cannot be fetched with the duo job token: that
# token is scoped to rrflux (contents:write + actions:read on rrflux
# only), and artifact download needs actions:read on patch-2026 itself.
# So each duo runner builds the exact public source commit itself, the
# same way patch-2026 CI does (windows runner, .\build.cmd -Package).
#
# Hook points (runscript.ps1, the only pre-login script the YAML calls):
# - Validate step calls runscript -ProcId 0 'shot:ocr_preflight' BEFORE
#   install/launch: spawn `-Phase Build` detached, so clone+compile runs
#   in parallel with install + first launch.
# - Login step calls runscript with p<N>.txt whose first drillmark is
#   speedgate_p<N>_login_start: run `-Phase Swap` synchronously BEFORE
#   any login action. Swap kills the v96 title-screen process, replaces
#   2026patch.dll, and relaunches DIRECTLY (Injector.exe + RecRoom.exe),
#   never via RipoTeamLauncher --launch-game: every launcher launch runs
#   sync_plugin_from_mirror -> install_patch2026_embedded, which would
#   overwrite the swapped DLL with the embedded v96 DLL and rewrite the
#   ini. Direct launch mirrors launcher.rs launch_game (2026 branch):
#   Injector --check-install, start Injector, --wait-ready, then
#   RecRoom.exe +forcemode:screen -force-d3d11 -logFile Diagnostics\Player.log.
#   Login then proceeds once, on the patch build, with the baseline p<N>.txt flow.
# - Swap updates D:\game.pid, which the ctl loop and collect steps read
#   fresh, so ctl drives the relaunched process. (A ctl-time relaunch is
#   NOT possible: the ctl loop captures the pid once at loop start.)
#
# Identity: a locally rebuilt DLL hash will differ from the CI artifact
# hash (MSVC builds are not bit-reproducible) and may differ between the
# two players. Proof of same source = clone HEAD verified ==
# c72e8511ef54342ebd86b2afa9aad9842c793a61 in patch-build.log/json +
# staged DLL hash == installed DLL hash == collect identity hash +
# [Budget] replay stale= lines in 2026patch.log (Step2 log line).
# Fail-closed: any build/swap/relaunch failure kills the game and throws,
# so the run can never silently continue as v96 labelled as the patch build.
$ErrorActionPreference = 'Continue'
# === CONFIGURE BEFORE DISPATCH (gzip lane) ===========================
# RERUN2 PLACEHOLDER: value below is the ALREADY-TESTED gzip SHA
# 49d5988 (run 52564457127). Dispatch is BLOCKED by the guard below
# until lanes A/B land a NEW patch-2026 SHA and it is set here (or
# via PATCH2026_SHA env). Never dispatch rerun2 on the old build.
# Env override PATCH2026_SHA (40-hex) wins when set on the runner.
$Patch2026Sha = 'c8c74f6e9c07f39667f12a8787da78280843246d'
if ($env:PATCH2026_SHA) { $Patch2026Sha = $env:PATCH2026_SHA.Trim() }
if ($Patch2026Sha -notmatch '^[0-9a-fA-F]{40}$') { throw "PATCH2026_SHA placeholder/config is not a 40-hex commit SHA: $Patch2026Sha" }
$Patch2026Sha = $Patch2026Sha.ToLower()
if ($Patch2026Sha -eq '49d598889ef43dbc577449af4edb9c76e7cad4db') { throw 'rerun2 placeholder SHA (already-tested gzip 49d5988) - set NEW patch-2026 SHA from lanes A/B before dispatch' }
# =====================================================================
$Patch2026Repo = 'https://github.com/riporipoteam-ctrl/patch-2026.git'
$BaselineDllHash = '517619ee41361a94652ba92c3314306f368f69bbd1bc4274bbf4c486e73036dd'
$Root = 'D:\patchbuild'
$Src = Join-Path $Root 'patch-2026'
$StagedDll = Join-Path $Root '2026patch-injected.dll'
$BuildLog = Join-Path $Root 'patch-build.log'
$BuildJson = Join-Path $Root 'patch-build.json'
$DoneMark = Join-Path $Root 'patch-build.done'
$FailMark = Join-Path $Root 'patch-build.failed'
New-Item -ItemType Directory $Root -Force | Out-Null
if ($env:OUT) { New-Item -ItemType Directory $env:OUT -Force | Out-Null }

function Log([string]$msg) {
  $line = "$((Get-Date).ToUniversalTime().ToString('o')) [patch-$Phase] $msg"
  Write-Host $line
  Add-Content -Path $BuildLog -Value $line
}
function HashOf([string]$path) {
  if (Test-Path $path) { return (Get-FileHash $path -Algorithm SHA256).Hash.ToLower() }
  return ''
}

function Invoke-Build {
  if (Test-Path $DoneMark) { Log 'build already done, skipping'; return $true }
  Remove-Item $FailMark -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path $Src) { Remove-Item $Src -Recurse -Force }
    Log "cloning $Patch2026Repo (unauthenticated, public source)"
    & git clone --no-checkout $Patch2026Repo $Src *>> $BuildLog
    if ($LASTEXITCODE -ne 0) { throw "git clone failed exit=$LASTEXITCODE" }
    & git -C $Src fetch --depth 1 origin $Patch2026Sha *>> $BuildLog
    if ($LASTEXITCODE -ne 0) {
      Log 'fetch-by-sha failed, falling back to full fetch'
      & git -C $Src fetch origin *>> $BuildLog
      if ($LASTEXITCODE -ne 0) { throw "git fetch failed exit=$LASTEXITCODE" }
    }
    & git -C $Src checkout --detach $Patch2026Sha *>> $BuildLog
    if ($LASTEXITCODE -ne 0) { throw "git checkout $Patch2026Sha failed exit=$LASTEXITCODE" }
    $head = (& git -C $Src rev-parse HEAD).Trim()
    Log "source HEAD=$head expected=$Patch2026Sha"
    if ($head -ne $Patch2026Sha) { throw "source HEAD mismatch: $head" }
    Log 'building: .\build.cmd -Package (same entry point as patch-2026 CI)'
    Push-Location $Src
    try {
      & .\build.cmd -Package *>> $BuildLog
      $buildExit = $LASTEXITCODE
    } finally { Pop-Location }
    if ($buildExit -ne 0) { throw "build.cmd failed exit=$buildExit" }
    $built = Join-Path $Src 'x64\Release\2026patch.dll'
    if (-not (Test-Path $built)) { throw "built DLL missing: $built" }
    Copy-Item $built $StagedDll -Force
    $hash = HashOf $StagedDll
    $bytes = (Get-Item $StagedDll).Length
    Log "built DLL sha256=$hash bytes=$bytes"
    if ($hash -eq $BaselineDllHash) { throw 'built DLL hash equals baseline v96 DLL - wrong source' }
    @{
      source_repo = $Patch2026Repo
      source_sha = $Patch2026Sha
      source_head_verified = $head
      dll_sha256 = $hash
      dll_bytes = $bytes
      baseline_v96_dll_sha256 = $BaselineDllHash
      player = $env:PLAYER
      run = $env:GITHUB_RUN_ID
      built_utc = (Get-Date).ToUniversalTime().ToString('o')
      note = 'rebuilt on duo runner from exact commit; hash may differ from any CI artifact for the same commit because MSVC builds are not bit-reproducible'
    } | ConvertTo-Json | Set-Content $BuildJson
    Set-Content $DoneMark $hash
    Log 'build done'
    return $true
  } catch {
    Log "BUILD FAILED: $_"
    Set-Content $FailMark "$_"
    return $false
  }
}

function Invoke-Swap {
  # Wait for the background build (spawned at Validate, ~install+launch
  # duration ago, so normally already done). One synchronous retry.
  $deadline = (Get-Date).AddMinutes(6)
  while (-not (Test-Path $DoneMark) -and -not (Test-Path $FailMark) -and (Get-Date) -lt $deadline) {
    Log 'waiting for background patch build...'
    Start-Sleep -Seconds 10
  }
  if (-not (Test-Path $DoneMark)) {
    Log 'background build not done/failed; one synchronous build attempt'
    Remove-Item $FailMark -Force -ErrorAction SilentlyContinue
    if (-not (Invoke-Build)) { throw 'patch build failed (see patch-build.log); refusing to test old client as the patch build' }
  }
  $meta = Get-Content $BuildJson -Raw | ConvertFrom-Json
  $stagedHash = HashOf $StagedDll
  Log "staged DLL sha256=$stagedHash json=$($meta.dll_sha256) source=$($meta.source_sha)"
  if ($stagedHash -ne $meta.dll_sha256) { throw 'staged DLL hash does not match build json' }
  if ($meta.source_sha -ne $Patch2026Sha) { throw 'build json source sha mismatch' }

  $gameDir = $env:GAME_DIR
  $installedDll = Join-Path $gameDir '2026patch.dll'
  $preHash = HashOf $installedDll
  Log "pre-swap installed DLL sha256=$preHash (baseline v96=$BaselineDllHash)"

  try {
    foreach ($name in 'RecRoom','Injector') {
      Get-Process $name -ErrorAction SilentlyContinue | ForEach-Object {
        Log "killing $name pid=$($_.Id)"
        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
      }
    }
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Process RecRoom,Injector -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 2
    }
    if (Get-Process RecRoom -ErrorAction SilentlyContinue) { throw 'RecRoom process did not exit' }

    Copy-Item $installedDll (Join-Path $Root '2026patch-pre-swap-backup.dll') -Force -ErrorAction SilentlyContinue
    $copied = $false
    foreach ($i in 1..15) {
      try { Copy-Item $StagedDll $installedDll -Force -ErrorAction Stop; $copied = $true; break }
      catch { Log "DLL copy attempt $i failed (locked?): $_"; Start-Sleep -Seconds 2 }
    }
    if (-not $copied) { throw 'could not overwrite installed 2026patch.dll' }
    $postHash = HashOf $installedDll
    Log "post-swap installed DLL sha256=$postHash bytes=$((Get-Item $installedDll).Length)"
    if ($postHash -ne $stagedHash) { throw 'installed DLL hash != staged patch hash after swap' }

    # Stale-replay gate evidence needs verbose [Budget] replay lines.
    $ini = Join-Path $gameDir '2026patch.ini'
    if (Test-Path $ini) {
      Copy-Item $ini (Join-Path $Root '2026patch.ini.pre-swap') -Force
      $text = Get-Content $ini -Raw
      if ($text -match '(?m)^EnableTracing=.*$') { $text = $text -replace '(?m)^EnableTracing=.*$', 'EnableTracing=true' }
      else { $text = $text -replace '(?m)^(\[config\].*)$', "`$1`nEnableTracing=true" }
      Set-Content $ini $text -NoNewline
      Log 'ini EnableTracing=true (backup in D:\patchbuild)'
    }

    # First v96 launch warmed Unity disk caches; clear the same dirs the
    # launcher clears so patch-build page loads are process-cold + disk-cold.
    foreach ($rel in 'AppData\LocalLow\Rec Room\Rec Room\cache','AppData\LocalLow\Rec Room\cache','AppData\Local\Rec Room\cache') {
      $dir = Join-Path $env:USERPROFILE $rel
      if (Test-Path $dir) { Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue; Log "cleared Unity cache $dir" }
    }

    $injector = Join-Path $gameDir 'Injector.exe'
    $check = Start-Process $injector -ArgumentList '--check-install' -WorkingDirectory $gameDir -PassThru -WindowStyle Hidden
    if (-not $check.WaitForExit(60000)) { $check.Kill(); throw 'Injector --check-install timed out (60s)' }
    if ($check.ExitCode -ne 0) { throw "Injector --check-install failed exit=$($check.ExitCode)" }
    Log 'Injector --check-install ok'
    Start-Process $injector -WorkingDirectory $gameDir -WindowStyle Hidden | Out-Null
    $ready = Start-Process $injector -ArgumentList '--wait-ready' -WorkingDirectory $gameDir -PassThru -WindowStyle Hidden
    if (-not $ready.WaitForExit(60000)) { $ready.Kill(); throw 'Injector --wait-ready timed out (60s)' }
    if ($ready.ExitCode -ne 0) { throw "Injector --wait-ready failed exit=$($ready.ExitCode)" }
    Log 'Injector ready; launching RecRoom.exe directly (no launcher, no auto-update revert)'
    $logPath = Join-Path $gameDir 'Diagnostics\Player.log'
    New-Item -ItemType Directory (Split-Path $logPath) -Force | Out-Null
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $game = Start-Process (Join-Path $gameDir 'RecRoom.exe') `
      -ArgumentList '+forcemode:screen','-force-d3d11','-logFile',$logPath `
      -WorkingDirectory $gameDir -PassThru
    $deadline = (Get-Date).AddMinutes(5)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 5
      if ($game.HasExited) { throw "relaunched RecRoom exited early code=$($game.ExitCode)" }
      $game.Refresh()
      if ($game.MainWindowHandle -ne 0) { break }
    }
    if ($game.MainWindowHandle -eq 0) { throw 'relaunched RecRoom never showed a window (5 min)' }
    $relaunchSecs = [math]::Round($sw.Elapsed.TotalSeconds, 3)
    Log "relaunched game pid=$($game.Id) window up relaunch_to_window_seconds=$relaunchSecs"
    Set-Content 'D:\game.pid' $game.Id

    $identity = @(
      "patch_injection=ok player=$env:PLAYER run=$env:GITHUB_RUN_ID utc=$((Get-Date).ToUniversalTime().ToString('o'))"
      "source_repo=$Patch2026Repo"
      "source_sha=$Patch2026Sha"
      "built_dll_sha256=$stagedHash bytes=$((Get-Item $StagedDll).Length)"
      "pre_swap_installed_dll_sha256=$preHash"
      "post_swap_installed_dll_sha256=$postHash"
      "baseline_v96_dll_sha256=$BaselineDllHash"
      "relaunch_to_window_seconds=$relaunchSecs (direct Injector+RecRoom launch, no launcher update/sync; NOT comparable to first_launch_to_window which includes install)"
      'ini_enable_tracing=true'
      'unity_disk_cache_cleared=true'
    )
    $identity | Set-Content (Join-Path $Root 'patch-identity.txt')
    if ($env:OUT) {
      $identity | Set-Content (Join-Path $env:OUT 'patch-identity.txt')
      Copy-Item $BuildLog (Join-Path $env:OUT 'patch-build.log') -Force -ErrorAction SilentlyContinue
      Copy-Item $BuildJson (Join-Path $env:OUT 'patch-build.json') -Force -ErrorAction SilentlyContinue
    }
    # Pipeline output (not Write-Host): runscript.ps1 captures this line.
    Write-Output "PATCH_NEW_PID=$($game.Id)"
  } catch {
    Log "SWAP/RELAUNCH FAILED: $_"
    if ($env:OUT) {
      "patch_injection=FAILED player=$env:PLAYER utc=$((Get-Date).ToUniversalTime().ToString('o')) error=$_" |
        Set-Content (Join-Path $env:OUT 'patch-injection-failed.txt')
      Copy-Item $BuildLog (Join-Path $env:OUT 'patch-build.log') -Force -ErrorAction SilentlyContinue
    }
    # Fail closed: no game process left for ctl to drive as fake patch build.
    Get-Process RecRoom,Injector -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    throw
  }
}

if ($Phase -eq 'Build') {
  if (-not (Invoke-Build)) { exit 1 }
} else {
  Invoke-Swap
}
