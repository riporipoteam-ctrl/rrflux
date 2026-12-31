param([switch]$Summary)
# Copy the client/launcher logs into $env:OUT\logs (password redacted). Safe to call repeatedly.
$dst = "$env:OUT\logs"
New-Item -ItemType Directory $dst -Force | Out-Null
$cands = @(
  "$env:GAME_DIR\Diagnostics\Player.log",
  "$env:GAME_DIR\Diagnostics\Player-prev.log",
  "$env:LOCALAPPDATA\FluxRec\Diagnostics\Player.log",
  "$env:USERPROFILE\AppData\LocalLow\Against Gravity\Rec Room\Player.log",
  "$env:USERPROFILE\AppData\LocalLow\Against Gravity\Rec Room\Player-prev.log",
  "$env:GAME_DIR\2026patch.log",
  "$env:GAME_DIR\tachyon-server\tachyon.log",
  "$env:GAME_DIR\Referee.Launcher.log"
)
foreach ($c in $cands) {
  if (Test-Path $c) {
    $name = ($c.Substring(3) -replace '[\\: ]', '_')
    # Player.log is held open by the game: copy through a shared read handle.
    try {
      $fs = [System.IO.File]::Open($c, 'Open', 'Read', 'ReadWrite')
      $out = [System.IO.File]::Create((Join-Path $dst $name)); $fs.CopyTo($out); $out.Close(); $fs.Close()
    } catch { Write-Host "copy failed $c : $_" }
  }
}
Get-ChildItem "$env:LOCALAPPDATA\FluxRec" -Filter *.log -Recurse -ErrorAction SilentlyContinue | ForEach-Object { Copy-Item $_.FullName (Join-Path $dst ("localappdata_" + $_.Name)) -Force -ErrorAction SilentlyContinue }
Get-ChildItem $dst -File | ForEach-Object {
  $t = Get-Content $_.FullName -Raw -ErrorAction SilentlyContinue
  if ($t -and $env:DUO_PASS -and $t.Contains($env:DUO_PASS)) { $t.Replace($env:DUO_PASS, '***') | Set-Content $_.FullName -NoNewline }
}
# One grep-able digest of the lines that prove who is in which room.
$pl = Join-Path $dst 'FluxRec_Diagnostics_Player.log'
if (Test-Path $pl) {
  Select-String -Path $pl -Pattern 'Player joined|Player left|playerCount|Initial Room Load|ConnectToRoomInstance|OnClientConnectedCallback|SafeLoadSceneAsync|Disconnect|instance [0-9]' |
    ForEach-Object { $_.Line.Substring(0, [Math]::Min(300, $_.Line.Length)) } | Set-Content (Join-Path $env:OUT 'room-digest.txt')
  if ($Summary -and (Test-Path (Join-Path $env:OUT 'room-digest.txt'))) { Get-Content (Join-Path $env:OUT 'room-digest.txt') | Select-Object -Last 60 | Write-Host }
}

# Preserve installed patch identity/configuration without collecting unrelated environment secrets.
$patch = Join-Path $env:GAME_DIR '2026patch.dll'
if (Test-Path $patch) {
  "2026patch.dll sha256=$((Get-FileHash $patch -Algorithm SHA256).Hash.ToLower()) bytes=$((Get-Item $patch).Length)" | Set-Content (Join-Path $env:OUT 'patch-identity.txt')
}
$ini = Join-Path $env:GAME_DIR '2026patch.ini'
if (Test-Path $ini) { Copy-Item $ini (Join-Path $dst '2026patch.ini') -Force }
Get-ChildItem Env: | Where-Object { $_.Name -match '^(FLUX|RIPO|RR2026|RR_PATCH|RECROOM).*' -and $_.Name -match '(DISABLE|ENABLE|ULTRA|UIFIX|PATCH|KILL)' -and $_.Name -notmatch '(TOKEN|PASS|SECRET|KEY|AUTH)' } |
  Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" } | Set-Content (Join-Path $env:OUT 'patch-switch-environment.txt')

# A summary of activation and UI actions is evidence to inspect, not an automatic UI pass.
$nativeLog = Join-Path $dst 'FluxRec_2026patch.log'
if (Test-Path $nativeLog) {
  Select-String -Path $nativeLog -Pattern '\[Build\]|\[Config\]|\[UiRuntime\]|\[UiFix\]|\[Ultra\]|\[Radio\]|activation=|Daily|Report Card' |
    ForEach-Object { $_.Line } | Set-Content (Join-Path $env:OUT 'patch-ui-diagnostics.txt')
}

# Radio Update 50 digest: every [Radio] line from any collected patch log.
$radioLines = Get-ChildItem $dst -File -ErrorAction SilentlyContinue | ForEach-Object {
  Select-String -Path $_.FullName -Pattern '\[Radio\]' -ErrorAction SilentlyContinue
} | ForEach-Object { $_.Line.Substring(0, [Math]::Min(400, $_.Line.Length)) }
if ($radioLines) { $radioLines | Set-Content (Join-Path $env:OUT 'radio-digest.txt') }
else { 'no [Radio] lines in collected logs' | Set-Content (Join-Path $env:OUT 'radio-digest.txt') }
if ($Summary) { Get-Content (Join-Path $env:OUT 'radio-digest.txt') | Select-Object -Last 80 | Write-Host }


# --- Winter logo bundle extraction (2026-12-24, player 1) ---
# Speed gate 2026-12-29: OFF unless SPEEDGATE_COLLECT_EXTRAS=1. It ran
# pip install + a bundle scan inside collect, which the ctl loop calls
# after every command set - pure ctl-window loss for a speed run.
# Scan installed Addressables bundles for RecRoomLogo_WinterWonderland_Sprite,
# patch it with the BLUE SNOW Flux Rec logo (assets/fluxrec-winter-logo.png.b64,
# bd869a2b on main; fluxrec-icon.png does not exist on ci/duo-2026), publish
# filename/md5/size + base64 gzip to out-p1 (winter-logo.txt / winter-logo.b64).
# No pre-set once-marker: retry on every collect until outputs exist.
try {
  if ($env:SPEEDGATE_COLLECT_EXTRAS -eq '1' -and $env:PLAYER -eq '1' -and -not (Test-Path (Join-Path $env:OUT 'winter-logo.b64'))) {
    $pyExe = (Get-Command python -ErrorAction SilentlyContinue).Source
    if (-not $pyExe) { $pyExe = (Get-Command py -ErrorAction SilentlyContinue).Source }
    & $pyExe -m pip install --quiet "UnityPy==1.25.4" etcpak pillow 2>&1 | Select-Object -Last 2 | Write-Host
    $wpy = @'
import base64, gzip, hashlib, os, pathlib, subprocess, sys
import UnityPy
UnityPy.config.FALLBACK_UNITY_VERSION = '6000.0.27f1'
aa = pathlib.Path(os.environ['GAME_DIR']) / 'RecRoom_Data' / 'StreamingAssets' / 'aa' / 'StandaloneWindows64'
target = aa / '6f30dd6f3c79b440aa7d68c3cb041eef.bundle'
found = [target] if target.exists() else []
if not found:
    for p in sorted(aa.glob('*.bundle')):
        try:
            env = UnityPy.load(str(p))
            for obj in env.objects:
                if obj.type.name == 'Texture2D' and obj.peek_name() == 'RecRoomLogo_WinterWonderland_Sprite':
                    found.append(p)
        except Exception:
            pass
print('winter bundles:', found, flush=True)
assert len(found) == 1, found
ws = pathlib.Path(os.environ['GITHUB_WORKSPACE'])
icon = pathlib.Path(r'D:\fluxrec-winter-logo.png')
raw_png = base64.b64decode(''.join((ws/'game/installer/assets/fluxrec-winter-logo.png.b64').read_text().split()))
assert raw_png[:8] == b'\x89PNG\r\n\x1a\n', raw_png[:8]
icon.write_bytes(raw_png)
print('snow icon bytes', len(raw_png), 'sha256', hashlib.sha256(raw_png).hexdigest(), flush=True)
patched = pathlib.Path(r'D:\winter-patched.bundle.gz')
subprocess.run([sys.executable, str(ws/'game/installer/tools/apply_fluxrec_logo.py'),
                str(found[0]), str(icon), str(patched)], check=True)
raw = gzip.decompress(patched.read_bytes())
out = pathlib.Path(os.environ['OUT'])
(out/'winter-logo.txt').write_text(f"file={found[0].name}\nmd5={hashlib.md5(raw).hexdigest()}\nsize={len(raw)}\n")
(out/'winter-logo.b64').write_text(base64.b64encode(patched.read_bytes()).decode())
print('winter done', found[0].name, hashlib.md5(raw).hexdigest(), len(raw), flush=True)
'@
    Set-Content D:\winter_extract.py $wpy -Encoding utf8
    & $pyExe D:\winter_extract.py 2>&1 | Tee-Object "$env:OUT\winter-logo-log.txt" | Write-Host
    if (Test-Path (Join-Path $env:OUT 'winter-logo.b64')) { Set-Content 'D:\winter-logo-done.txt' '1' }
  }
} catch { Write-Host "winter extraction failed: $_"; "FAILED: $_" | Set-Content "$env:OUT\winter-logo-error.txt" -ErrorAction SilentlyContinue }


# --- Lane B outage-drill convergence evidence (2026-12-25) ---
try {
  if ($env:SPEEDGATE_COLLECT_EXTRAS -ne '1') { throw 'skipped_speed_gate' }
  $stamp = (Get-Date).ToUniversalTime().ToString('o')
  $hostsBlocked = [bool](Select-String -Path "$env:WINDIR\System32\drivers\etc\hosts" -Pattern 'FLUX-LANE-B-DRILL' -ErrorAction SilentlyContinue)
  $iniLine = ''
  try { $iniLine = (Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain|FailoverHost|RoomieRealtimeHost|MidSessionFailover' | ForEach-Object { $_.Line }) -join ' ' } catch {}
  $cmo = ''; try { $cmo = (Invoke-WebRequest 'https://vm-server.madebycmo.com/health' -TimeoutSec 15 -UseBasicParsing).Content } catch { $cmo = "ERR $($_.Exception.Message)" }
  $cfSub = ''; try { $cfSub = (Invoke-WebRequest 'https://clubs.ripo-ripoteam.workers.dev/subscription/subscriberCount/23' -TimeoutSec 15 -UseBasicParsing).Content } catch { $cfSub = "ERR $($_.Exception.Message)" }
  $cmoSub = ''; try { $cmoSub = (Invoke-WebRequest 'https://vm-server.madebycmo.com/subscription/subscriberCount/23' -TimeoutSec 15 -UseBasicParsing).Content } catch { $cmoSub = "ERR $($_.Exception.Message)" }
  "$stamp collect hosts_blocked=$hostsBlocked ini=[$iniLine] cmo_health=$cmo cf_subscriberCount23=$cfSub cmo_subscriberCount23=$cmoSub" | Add-Content (Join-Path $env:OUT 'drill-convergence.txt')
} catch { if ("$_" -ne 'skipped_speed_gate') { Write-Host "drill convergence collect failed: $_" } }

# --- Lane B failover/plugin digest (2026-12-25 retry) ---
try {
  $fo = Get-ChildItem $dst -File -ErrorAction SilentlyContinue | ForEach-Object {
    Select-String -Path $_.FullName -Pattern '\[FAILOVER\]|Mid-Session|Failover Host|RecNetPlugin|switch_ms' -ErrorAction SilentlyContinue
  } | ForEach-Object { $_.Line.Substring(0, [Math]::Min(400, $_.Line.Length)) }
  $bep = @("$env:GAME_DIR\BepInEx\LogOutput.log","$env:GAME_DIR\BepInEx\LogOutput.1.log")
  foreach ($b in $bep) { if (Test-Path $b) { Copy-Item $b (Join-Path $dst ("bepinex_" + (Split-Path $b -Leaf))) -Force -ErrorAction SilentlyContinue } }
  $fo2 = Get-ChildItem $dst -Filter 'bepinex_*' -File -ErrorAction SilentlyContinue | ForEach-Object {
    Select-String -Path $_.FullName -Pattern '\[FAILOVER\]|Mid-Session|Failover|plugin|Plugin' -ErrorAction SilentlyContinue
  } | ForEach-Object { $_.Line.Substring(0, [Math]::Min(400, $_.Line.Length)) }
  $all = @($fo) + @($fo2)
  if ($all) { $all | Set-Content (Join-Path $env:OUT 'failover-digest.txt') }
  else { 'no [FAILOVER] lines in collected logs (plugin failover not proven / not in build)' | Set-Content (Join-Path $env:OUT 'failover-digest.txt') }
} catch { "failover digest failed: $_" | Set-Content (Join-Path $env:OUT 'failover-digest.txt') }

# --- Speed-gate identity + timing digest (2026-12-29) ---
# Workflow file cannot be edited (GitHub App lacks workflows permission,
# 403 on baseline push), so launcher_tag stays at the workflow default
# and the launcher auto-updates. Version proof therefore comes from the
# installed files themselves, recorded here on every collect: DLL hash
# is the build identity. Baseline v1.1.96/v1.1.94 DLL (run 52390265060,
# both players): sha256=517619ee41361a94652ba92c3314306f368f69bbd1bc4274bbf4c486e73036dd
# bytes=536064. A different hash means a different build - label the run
# by the hash, never by the intended version.
try {
  $lines = @()
  $lines += "collected_utc=$((Get-Date).ToUniversalTime().ToString('o')) run=$env:GITHUB_RUN_ID player=$env:PLAYER user=$env:DUO_USER"
  foreach ($f in '2026patch.dll','RipoTeamLauncher.exe','RecRoom.exe','Injector.exe') {
    $fp = Join-Path $env:GAME_DIR $f
    if (Test-Path $fp) { $lines += "$f sha256=$((Get-FileHash $fp -Algorithm SHA256).Hash.ToLower()) bytes=$((Get-Item $fp).Length)" }
    else { $lines += "$f MISSING" }
  }
  $dllHash = ''
  if (Test-Path (Join-Path $env:GAME_DIR '2026patch.dll')) { $dllHash = (Get-FileHash (Join-Path $env:GAME_DIR '2026patch.dll') -Algorithm SHA256).Hash.ToLower() }
  if ($dllHash -eq '517619ee41361a94652ba92c3314306f368f69bbd1bc4274bbf4c486e73036dd') { $lines += 'dll_verdict=MATCHES baseline v1.1.96/v1.1.94 DLL (run 52390265060)' }
  elseif ($dllHash) { $lines += 'dll_verdict=DIFFERS from baseline v1.1.96/v1.1.94 DLL - this run is a different build, label by hash' }
  # Patch injection identity (2026-12-29, generic): installed hash must
  # equal the hash built on this runner from the configured patch-2026
  # SHA (patch-inject.ps1 $Patch2026Sha placeholder, default c72e851).
  if (Test-Path 'D:\patchbuild\patch-build.json') {
    try {
      $pb = Get-Content 'D:\patchbuild\patch-build.json' -Raw | ConvertFrom-Json
      $lines += "patch_source_sha=$($pb.source_sha) patch_built_dll_sha256=$($pb.dll_sha256)"
      $shortSha = ([string]$pb.source_sha).Substring(0, [Math]::Min(7, ([string]$pb.source_sha).Length))
      if ($dllHash -eq $pb.dll_sha256) { $lines += "patch_verdict=INSTALLED DLL IS PATCH-2026 BUILD FROM $shortSha" }
      else { $lines += 'patch_verdict=MISMATCH installed DLL is NOT the patch build - do not label this run with the configured SHA' }
    } catch { $lines += "patch_verdict=UNREADABLE patch-build.json: $_" }
  } else { $lines += 'patch_verdict=NO PATCH BUILD ON THIS RUNNER - old-client run' }
  if (Test-Path 'D:\patchbuild\patch-identity.txt') { $lines += (Get-Content 'D:\patchbuild\patch-identity.txt') }
  $lt = Join-Path $env:OUT 'launch-timing.txt'
  if (Test-Path $lt) { $lines += (Get-Content $lt) }
  $ini2 = Join-Path $env:GAME_DIR '2026patch.ini'
  if (Test-Path $ini2) { $lines += (Select-String -Path $ini2 -Pattern 'ApiHost|ServerDomain|FailoverHost|RoomieRealtimeHost|MidSessionFailover|Version' | ForEach-Object { "ini: $($_.Line)" }) }
  $lines | Set-Content (Join-Path $env:OUT 'speed-gate-identity.txt')
} catch { Write-Host "speed-gate identity failed: $_" }
try {
  $dig = @()
  foreach ($lf in @((Join-Path $dst 'FluxRec_2026patch.log'), (Join-Path $dst 'FluxRec_Diagnostics_Player.log'))) {
    if (Test-Path $lf) {
      $dig += "== $lf"
      $dig += (Select-String -Path $lf -Pattern '\[Timing\]|\[Budget\]|\[Endpoint\]|\[Poll\]|\[Build\]|\[Gzip\]|gzip|Content-Encoding|Accept-Encoding|decompress|gameconfigs|Initial Room Load|Player joined|SafeLoadSceneAsync|\[Camera4K\]|EncodeToJPG|EncodeToPNG|sharecamera|roomie|Roomie|v1/realtime' |
        ForEach-Object { $_.Line.Substring(0, [Math]::Min(400, $_.Line.Length)) })
    }
  }
  # Explicit proof counters (Step2 stale replay + gzip lane): zero is a
  # finding, never silently absent. Lines themselves are in $dig above
  # and in gzip-digest.txt below.
  $allLogText = ''
  foreach ($lf2 in @((Join-Path $dst 'FluxRec_2026patch.log'), (Join-Path $dst 'FluxRec_Diagnostics_Player.log'))) {
    if (Test-Path $lf2) { $allLogText += (Get-Content $lf2 -Raw -ErrorAction SilentlyContinue) }
  }
  $budgetReplay = ([regex]::Matches($allLogText, '\[Budget\] replay age_ms=\d+ stale=1')).Count
  $budgetReplayAge = ([regex]::Matches($allLogText, '\[Budget\] replay age_ms=')).Count
  $budgetReplayedTotal = 0
  foreach ($m in [regex]::Matches($allLogText, '\[Budget\] replayed (\d+) requests')) { $budgetReplayedTotal = [int]$m.Groups[1].Value }
  $pollLines = ([regex]::Matches($allLogText, '\[Poll\]')).Count
  $gzipLines = @()
  foreach ($lf3 in @((Join-Path $dst 'FluxRec_2026patch.log'), (Join-Path $dst 'FluxRec_Diagnostics_Player.log'))) {
    if (Test-Path $lf3) {
      $gzipLines += (Select-String -Path $lf3 -Pattern '\[Gzip\]|gzip|Content-Encoding|Accept-Encoding|decompress' |
        ForEach-Object { $_.Line.Substring(0, [Math]::Min(400, $_.Line.Length)) })
    }
  }
  $dig += "budget_replay_stale_count=$budgetReplay"
  $dig += "budget_replay_age_count=$budgetReplayAge"
  $dig += "budget_replayed_total=$budgetReplayedTotal"
  $dig += "poll_line_count=$pollLines"
  $dig += "gzip_proof_line_count=$($gzipLines.Count)"
  if ($dig.Count -le 4) { $dig += 'no [Timing]/[Budget]/[Endpoint]/gzip lines in collected logs (ladder shots + drill-log timestamps are the timing evidence)' }
  $dig | Set-Content (Join-Path $env:OUT 'speed-digest.txt')
  $gz = @("collected_utc=$((Get-Date).ToUniversalTime().ToString('o')) run=$env:GITHUB_RUN_ID player=$env:PLAYER",
          "gzip_proof_line_count=$($gzipLines.Count)",
          "budget_replay_stale_count=$budgetReplay",
          "budget_replay_age_count=$budgetReplayAge",
          "budget_replayed_total=$budgetReplayedTotal",
          "poll_line_count=$pollLines")
  if ($gzipLines.Count -gt 0) { $gz += $gzipLines }
  else { $gz += 'no gzip/Content-Encoding/decompress lines in collected logs - gzip proof NOT captured (check EnableTracing + gzip lane log tag)' }
  $gz | Set-Content (Join-Path $env:OUT 'gzip-digest.txt')
} catch { Write-Host "speed digest failed: $_" }
