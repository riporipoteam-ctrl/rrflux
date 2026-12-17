$ErrorActionPreference = 'Stop'
$procId = [int](Get-Content D:\game.pid)
. "$PSScriptRoot\runscript.ps1" -ProcId $procId -Script ''
$script:sequence = 0
$script:checks = [ordered]@{}
function Capture([string]$Name) {
  $script:sequence++
  $name = ('proof_{0:D3}_{1}' -f $script:sequence, $Name)
  Shot $name
  $path = Join-Path $ShotDir "${name}_client.png"
  $raw = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\ocr.ps1" -Path $path
  if ($LASTEXITCODE -ne 0) { throw "OCR failed: $raw" }
  $r = ($raw -join "`n") | ConvertFrom-Json
  $r | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $env:OUT "$name.json")
  return $r
}
function Click-At([int]$X,[int]$Y) {
  $o=Client-Origin; Mouse-Click ($o.X+$X) ($o.Y+$Y)
  Start-Sleep -Seconds 3
}
function Click-Word($Screen,[string]$Pattern,[int]$MinY=0,[int]$MaxY=1080) {
  $w = $Screen.words | Where-Object { $_.text -match $Pattern -and $_.y -ge $MinY -and $_.y -le $MaxY } | Select-Object -First 1
  if (-not $w) { throw "Visible target missing: $Pattern" }
  Click-At ([int]($w.x+$w.w/2)) ([int]($w.y+$w.h/2))
}
function Home {
  for ($i=0; $i -lt 5; $i++) {
    $r=Capture 'home_navigation'
    if ($r.text -match 'Announcement Details') { Click-At 354 194; continue }
    # Always navigate explicitly; do not infer watch toggle state.
    if ($r.text -match 'SETTINGS|Settings|PROFILE|Profile') {
      Click-At 381 1000; Click-At 381 1000
    } else { Hold-Key TAB 0.15; Start-Sleep -Seconds 8 }
    $r=Capture 'home_verified'
    if ($r.text -match 'Announcement Details') { Click-At 354 194; continue }
    if ($r.text -match 'Challenges' -and $r.text -match 'Rec\s*Cente') { return $r }
  }
  throw 'Could not verify watch Home screen'
}
function Feature([string]$Name,[scriptblock]$Action) {
  try { & $Action; $script:checks[$Name]='pass' }
  catch { $script:checks[$Name]=$_.Exception.Message; Write-Warning "$Name : $_"; Capture "${Name}_failed" | Out-Null }
  $script:checks | ConvertTo-Json | Set-Content "$env:OUT\ui-checks.json"
}
if ($env:PLAYER -eq '1') {
  Feature 'challenges_daily' {
    $r=Home
    for ($i=0; $i -lt 3; $i++) {
      Click-Word $r '^Challenges$' 150 400
      Start-Sleep -Seconds 15
      $s=Capture 'challenges_actual'
      if ($s.text -match 'Daily' -and $s.text -notmatch 'Announcement Details') { break }
      $r=Home
    }
    if ($s.text -notmatch 'Daily' -or $s.text -match 'Limited Time|Event has ended|Announcement Details') { throw 'Daily default not proven on actual Challenges screen' }
  }
  Feature 'profile_no_report_card' {
    $r=Home
    # Username header opens the actual profile; bottom Profile can merely select Home.
    Click-At 400 102; Click-At 400 102
    Start-Sleep -Seconds 30
    $s=Capture 'profile_actual'
    if ($s.text -notmatch 'Portfolio|Badges') { throw 'Profile navigation tabs not reached' }
    Click-Word $s '^Profile$' 100 350
    Start-Sleep -Seconds 15
    $s=Capture 'profile_selected_actual'
    if ($s.text -notmatch 'Portfolio|Badges' -or $s.text -notmatch 'Level|Bio|Cheer|Friend|Subscribe') { throw 'Loaded Profile tab not proven' }
    if ($s.text -match 'Get Report Card') { throw 'Get Report Card remains visible' }
  }
  Feature 'ultra_pressable' {
    $null=Home
    Click-At 1705 1000; Click-At 1705 1000
    Start-Sleep -Seconds 8
    $s=Capture 'settings_actual'; Click-Word $s '^Visuals$' 100 200
    Start-Sleep -Seconds 10
    $s=Capture 'visuals_before'
    $u=$s.words | Where-Object { $_.text -match '^Ultra$' -and $_.y -gt 250 -and $_.y -lt 500 } | Select-Object -First 1
    $options=@($s.words | Where-Object { $_.text -match '^(Low|Medium|High|Ultra)$' -and $_.y -gt 250 -and $_.y -lt 500 })
    if (-not $u -or @($options | Where-Object text -eq 'High').Count -ne 0 -or @($options | Where-Object text -eq 'Ultra').Count -ne 1 -or $options.Count -ne 3) { throw 'Expected exactly Low / Medium / Ultra native options' }
    # Force a real selection transition even if the native High preset was already active.
    Click-Word $s '^Low$' 250 500
    Start-Sleep -Seconds 5
    $s=Capture 'visuals_low_selected'
    Click-Word $s '^Ultra$' 250 500
    Start-Sleep -Seconds 30
    Capture 'visuals_ultra_pressed' | Out-Null
    $log=Get-Content "$env:GAME_DIR\2026patch.log" -Raw
    $log -split "`r?`n" | Where-Object { $_ -match '\[Ultra\]' } | Set-Content "$env:OUT\ultra-effective-readbacks.txt"
    if ($log -notmatch 'native-High-before-Ultra' -or $log -notmatch 'Ultra-after-apply') { throw 'Ultra before/after effective readbacks absent' }
    # c757cdb removed adaptive tiers entirely: fixed-native replaces tier=0.
    $after=($log -split '(?=\[Ultra\] effective phase=Ultra-after-apply)' | Select-Object -Last 1)
    if ($after -notmatch 'Ultra-after-apply.*requestedScale=1\.00 factors=1\.000/1\.000.*mode=fixed-native' -or $log -notmatch 'no adaptive lowering') { throw 'Ultra fixed full render scale not proven' }
    $targets=[ordered]@{antiAliasing=8;pixelLightCount=8;shadows=2;shadowDistance=300;shadowResolution=3;shadowCascades=4;lodBias=4;anisotropicFiltering=2;masterTextureLimit=0;softParticles=1;realtimeReflectionProbes=1;vSyncCount=0;targetFrameRate=-1;maximumLODLevel=0;billboardsFaceCameraPosition=1}
    foreach ($knob in $targets.Keys) {
      $value=$targets[$knob]
      if ($after -notmatch "effective $knob=$value readable=1 target=$value writable=1 rejected=0") { throw "Full Ultra target readback not proven: $knob=$value" }
    }
    if ($after -match 'sustained-pressure|performance tier=[1-9]|requestedScale=0\.') { throw 'Ultra downgrade diagnostic observed' }

  }
  $r=Home
  # Two clicks: the first can focus a world-space tile. Retry until actual room load.
  for ($i=0; $i -lt 3; $i++) {
    Click-At 1542 332; Click-At 1542 332
    # Do not reopen the watch or interrupt an in-flight room transition.
    $deadline=(Get-Date).AddMinutes(3)
    do {
      Start-Sleep -Seconds 10
      $pl=Get-Content "$env:GAME_DIR\Diagnostics\Player.log" -Raw
      if ($pl -match 'Player joined \^RecCenter in scene "Rec Center"') { break }
    } while ((Get-Date) -lt $deadline)
    $pl=Get-Content "$env:GAME_DIR\Diagnostics\Player.log" -Raw
    if ($pl -match 'Player joined \^RecCenter in scene "Rec Center"') { break }
    $r=Home
  }
  Capture 'leader_public_room' | Out-Null
  if ($pl -notmatch 'Player joined \^RecCenter in scene "Rec Center"') { throw 'Leader never entered public Rec Center; refusing to publish a dorm target' }
  $target=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$env:MY_ID" -TimeoutSec 20
  if ($target.shard -notmatch '^i\d+$') { throw 'Leader has no active room instance' }
  @{run=$env:GITHUB_RUN_ID; playerId=[int]$env:MY_ID; room='RecCenter'; instance=$target.roomInstanceId; shard=$target.shard} | ConvertTo-Json | Set-Content "$env:OUT\public-target.json"
} else {
  $dest=Join-Path $env:RUNNER_TEMP 'duo-public-target'
  $deadline=(Get-Date).AddMinutes(15)
  do {
    # The leader's completed upload is a latch for this exact run, never a stale account shard.
    & gh run download $env:GITHUB_RUN_ID -R $env:GITHUB_REPOSITORY -n duo-public-target -D $dest 2>$null
    if (Test-Path "$dest\public-target.json") { break }
    Start-Sleep -Seconds 15
  } while ((Get-Date) -lt $deadline)
  if (-not (Test-Path "$dest\public-target.json")) { throw 'No verified public-room target from leader' }
  $target=Get-Content "$dest\public-target.json" -Raw | ConvertFrom-Json
  if ($target.run -ne $env:GITHUB_RUN_ID -or $target.room -ne 'RecCenter') { throw 'Wrong public-room target' }
  Copy-Item "$dest\public-target.json" "$env:OUT\public-target.json"
  $null=Home
  Click-At 1105 1000; Click-At 1105 1000
  Start-Sleep -Seconds 15
  $s=Capture 'people_actual'
  # Both dedicated test accounts are friends. Follow the named leader, never independent matchmaking.
  if ($s.text -match 'Friends') { Click-Word $s '^Friends$'; Start-Sleep -Seconds 8; $s=Capture 'friends_actual' }
  Click-Word $s '^@?FluxTester42$'
  Start-Sleep -Seconds 10
  $s=Capture 'leader_profile'
  Click-Word $s '^Go$|^Join$|^Goto$'
  Start-Sleep -Seconds 60
  Capture 'follower_room' | Out-Null
  $actual=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$env:MY_ID" -TimeoutSec 20
  if ($actual.shard -ne $target.shard) { throw "Follow leader failed: expected $($target.shard), got $($actual.shard)" }
}
& "$PSScriptRoot\collect.ps1"
