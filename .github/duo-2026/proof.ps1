param([ValidateSet('Room','Features')][string]$Phase='Features')
$ErrorActionPreference = 'Stop'
$procId = [int](Get-Content D:\game.pid)
. "$PSScriptRoot\runscript.ps1" -ProcId $procId -Script ''
$script:sequence = if ($Phase -eq 'Room') { 0 } else { 1000 }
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
  $opened=$false
  for ($i=0; $i -lt 6; $i++) {
    try { $r=Capture 'home_navigation' } catch { Write-Host "Home capture unavailable: $_"; Start-Sleep -Seconds 5; continue }
    if ($r.text -match 'Announcement Details') { Click-At 354 194; continue }
    if ($r.text -match 'Challenges' -and $r.text -match 'Rec\s*Cente') { return $r }
    # Blank/transition frames must settle without toggling the watch repeatedly.
    if ($r.text -match 'Going to|Loading' -or ($r.text -match 'HOME' -and $r.text -notmatch 'Graphics Quality|Portfolio|Daily')) {
      Start-Sleep -Seconds 8; continue
    }
    if ($r.text -match 'SETTINGS|Settings|PROFILE|Profile') { Click-At 381 1000 }
    elseif (-not $opened) { Hold-Key TAB 0.15; $opened=$true }
    Start-Sleep -Seconds 5
  }
  Write-Host 'Home not recognized after bounded best-effort navigation; continuing without visual gate'
  return $r
}
function Select-Radio($Screen,[string]$Label) {
  $word=$Screen.words | Where-Object { $_.text -eq $Label -and $_.y -gt 250 -and $_.y -lt 500 } | Select-Object -First 1
  if (-not $word) { throw "Radio option not visible: $Label" }
  # Native radio hit area is the circle to the left of its label, not TMP text.
  $x=[int]($word.x-40); $y=[int]($word.y+$word.h/2)
  for ($attempt=0; $attempt -lt 3; $attempt++) {
    $pre=Capture "radio_${Label}_preclick_$attempt"
    if ($pre.text -notmatch 'Graphics Quality' -or $pre.text -notmatch 'Visuals') { throw 'Visuals menu disappeared; refusing a stale radio click' }
    $current=$pre.words | Where-Object { $_.text -eq $Label -and $_.y -gt 250 -and $_.y -lt 500 } | Select-Object -First 1
    if (-not $current) { throw "Radio control disappeared: $Label" }
    $x=[int]($current.x-40); $y=[int]($current.y+$current.h/2)
    # Move/focus first, then hold long enough for the slow Windows runner to sample input.
    $o=Client-Origin; Focus-Game
    [System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(($o.X+$x),($o.Y+$y))
    Start-Sleep -Milliseconds 500
    [WX]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 500
    [WX]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Seconds 3
    $screen=Capture "radio_${Label}_attempt_$attempt"
    if ($screen.text -notmatch 'Graphics Quality' -or $screen.text -notmatch 'Visuals') { throw 'Visuals menu lost after radio input; see screenshot and room/native logs' }
    $path=Join-Path $ShotDir (('proof_{0:D3}_radio_{1}_attempt_{2}_client.png' -f $script:sequence,$Label,$attempt))
    $bmp=[System.Drawing.Bitmap]::FromFile($path)
    try {
      # Selected native radio has an orange ring; hover on an unselected circle is grey.
      $orange=0
      for ($dx=-28; $dx -le 28; $dx++) { for ($dy=-28; $dy -le 28; $dy++) {
        if ($dx*$dx+$dy*$dy -ge 17*17 -and $dx*$dx+$dy*$dy -le 28*28) {
          $c=$bmp.GetPixel($x+$dx,$y+$dy)
          if ($c.R -gt 160 -and $c.G -gt 45 -and $c.G -lt 160 -and $c.B -lt 100 -and $c.R -gt $c.G*1.35) { $orange++ }
        }
      } }
    } finally { $bmp.Dispose() }
    "label=$Label x=$x y=$y orangeRingPixels=$orange" | Add-Content "$env:OUT\radio-selection-evidence.txt"
    if ($orange -gt 150) {
      $nativeLog = Get-Content "$env:GAME_DIR\2026patch.log" -Raw
      if ($nativeLog -notmatch '\[Ultra\] native quality click received mapping=\d+ settingsBefore=-?\d+ hardwareOverride=[01] platformSupported=[01]' -or
          $nativeLog -notmatch '\[Ultra\] native quality click forwarded settingsAfter=-?\d+ engineLevel=-?\d+') {
        throw 'Radio orange ring visible but native GraphicsQualityToggleImpl click callback log absent'
      }
      return $screen
    }
  }
  throw "Native radio selection not visually confirmed: $Label"
}
function Public-Join {
  $pl=Get-Content "$env:GAME_DIR\Diagnostics\Player.log" -Raw
  # Last room join, not any historical RecCenter visit.
  $joins=[regex]::Matches($pl,'Player joined ([^\r\n]+)')
  return ($joins.Count -gt 0 -and $joins[$joins.Count-1].Value -match 'Player joined \^RecCenter in scene "Rec Center"')
}
function Feature([string]$Name,[scriptblock]$Action) {
  try { & $Action; $script:checks[$Name]='pass' }
  catch { $script:checks[$Name]=$_.Exception.Message; Write-Host "::error::$Name : $_"; Capture "${Name}_failed" | Out-Null }
  $script:checks | ConvertTo-Json | Set-Content "$env:OUT\ui-checks.json"
}
if ($Phase -eq 'Features') {
 if ($env:PLAYER -eq '1') {
  Feature 'challenges_daily' {
    $r=Home
    Click-Word $r '^Challenges$' 150 400
    $settled=$false
    for ($i=0; $i -lt 12; $i++) {
      Start-Sleep -Seconds 5
      $s=Capture 'challenges_actual'
      if ($s.text -match 'Daily\s+Challenges|Daily\s+Challenge' -and $s.text -notmatch 'Limited Time|Event has ended|Announcement Details') { $settled=$true; break }
    }
    if (-not $settled) { throw 'Settled Daily challenge content not proven; a lone Daily tab is insufficient' }
  }

  Feature 'profile_no_report_card' {
    $r=Home
    # Username header opens the actual profile; bottom Profile can merely select Home.
    Click-At 400 102; Click-At 400 102
    Start-Sleep -Seconds 30
    $s=Capture 'profile_actual'
    if ($s.text -notmatch 'Portfolio|Badges') { throw 'Profile navigation tabs not reached' }
    Click-Word $s '^Profile$' 100 350
    $loaded=$false
    for ($i=0; $i -lt 12; $i++) {
      Start-Sleep -Seconds 5
      $s=Capture 'profile_selected_actual'
      $body=($s.words | Where-Object { $_.y -gt 200 -and $_.y -lt 800 } | ForEach-Object text) -join ' '
      if ($body -match [regex]::Escape($env:DUO_USER) -and $body -match 'Level|Cheer|Bio|Visit|Created|Joined') { $loaded=$true; break }
    }
    if (-not $loaded) { throw 'Profile body blank or username/stat content absent after bounded wait' }
    if ($s.text -match 'Get\s+Report\s+Card') { throw 'Get Report Card remains visible' }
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
    $s=Select-Radio $s 'Low'
    Start-Sleep -Seconds 5
    $s=Capture 'visuals_low_selected'
    $s=Select-Radio $s 'Ultra'
    Start-Sleep -Seconds 30
    Capture 'visuals_ultra_pressed' | Out-Null
    $log=Get-Content "$env:GAME_DIR\2026patch.log" -Raw
    $log -split "`r?`n" | Where-Object { $_ -match '\[Ultra\]' } | Set-Content "$env:OUT\ultra-effective-readbacks.txt"
    if ($log -notmatch '\[Ultra\] native quality index=\d+ name=' -or $log -notmatch '\[Ultra\] native quality-name discovery count=\d+ HighIndex=-?\d+') { throw 'Native quality-name/index discovery dump absent' }
    if ($log -notmatch '\[Ultra\] native quality click forwarded settingsAfter=') { throw 'Native Ultra click callback not logged' }
    if ($log -notmatch 'native-High-before-Ultra' -or $log -notmatch 'Ultra-after-apply') { throw 'Ultra before/after effective readbacks absent' }
    # c757cdb removed adaptive tiers entirely: fixed-native replaces tier=0.
    $after=($log -split '(?=\[Ultra\] effective phase=Ultra-after-apply)' | Select-Object -Last 1)
    if ($after -notmatch 'Ultra-after-apply.*requestedScale=1\.00 lastAcceptedScale=1\.00 factors=1\.000/1\.000.*mode=fixed-native' -or $log -notmatch 'no adaptive lowering') { throw 'Ultra fixed full render scale not proven' }
    $targets=[ordered]@{antiAliasing=8;pixelLightCount=8;shadowDistance=300;lodBias=4;vSyncCount=0;targetFrameRate=-1}
    foreach ($knob in $targets.Keys) {
      $value=$targets[$knob]
      if ($after -notmatch "effective $knob=$value readable=1 target=$value writable=1 rejected=0") { throw "Full Ultra target readback not proven: $knob=$value" }
    }
    if ($log -notmatch '\[Ultra\] URP (probe|skipped|effective)') { throw 'URP diagnostics absent: supported readbacks or explicit skip reason required' }
    if ($after -match '\[Ultra\] URP effective') {
      foreach ($knob in @('msaaSampleCount','renderScale','shadowDistance')) {
        $m=[regex]::Match($after,"URP effective phase=Ultra-after-apply $knob=([-0-9.]+) readable=1 writable=1 rejected=0")
        if (-not $m.Success) { throw "Supported URP target readback absent/rejected: $knob" }
        $value=[double]::Parse($m.Groups[1].Value,[Globalization.CultureInfo]::InvariantCulture)
        $floor=@{msaaSampleCount=8;renderScale=1;shadowDistance=300}[$knob]
        if ($value -lt $floor -or ($knob -eq 'renderScale' -and $value -ne 1)) { throw "URP target insufficient: $knob=$value" }
      }
    }
    if ($after -match 'sustained-pressure|performance tier=[1-9]|requestedScale=0\.') { throw 'Ultra downgrade diagnostic observed' }

  }
 }
 & "$PSScriptRoot\collect.ps1"
 $failed=@($script:checks.GetEnumerator() | Where-Object Value -ne 'pass')
 if ($failed.Count) { throw "UI proof requirements failed: $($failed | ForEach-Object { $_.Key + ': ' + $_.Value })" }
 return
}
if ($env:PLAYER -eq '1') {
  if (-not (Public-Join)) { $null=Home }
  # Two clicks: the first can focus a world-space tile. Retry until actual room load.
  for ($i=0; $i -lt 3; $i++) {
    if (Public-Join) { break }
    Click-At 1542 332; Click-At 1542 332
    # Do not reopen the watch or interrupt an in-flight room transition.
    $deadline=(Get-Date).AddMinutes(3)
    do {
      Start-Sleep -Seconds 10
      $pl=Get-Content "$env:GAME_DIR\Diagnostics\Player.log" -Raw
      if (Public-Join) { break }
    } while ((Get-Date) -lt $deadline)
    $pl=Get-Content "$env:GAME_DIR\Diagnostics\Player.log" -Raw
    if (Public-Join) { break }
    if (-not (Public-Join)) { $null=Home }
  }
  if (-not (Public-Join)) { throw 'Leader never entered public Rec Center; refusing to publish a dorm target' }
  # Room-load summary can trail Player joined by ~10 seconds. Wait for matching instance.
  $deadline=(Get-Date).AddSeconds(45)
  do {
    $target=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$env:MY_ID" -TimeoutSec 20
    $pl=Get-Content "$env:GAME_DIR\Diagnostics\Player.log" -Raw
    $instances=[regex]::Matches($pl,'Initial Room Load.*?\[instance (\d+)\]')
    $matched=$target.shard -match '^i\d+$' -and $instances.Count -gt 0 -and [string]$target.roomInstanceId -eq $instances[$instances.Count-1].Groups[1].Value
    if ($matched) { break }
    Start-Sleep -Seconds 5
  } while ((Get-Date) -lt $deadline)
  if (-not $matched) { throw 'Leader room log instance does not match live API within 45 seconds' }
  @{run=$env:GITHUB_RUN_ID; playerId=[int]$env:MY_ID; room='RecCenter'; instance=$target.roomInstanceId; shard=$target.shard} | ConvertTo-Json | Set-Content "$env:OUT\public-target.json"
  try { Capture 'leader_public_room' | Out-Null } catch { Write-Host "Room target saved; optional screenshot failed: $_" }
} else {
  $dest=Join-Path $env:RUNNER_TEMP 'duo-public-target'
  $deadline=(Get-Date).AddMinutes(23)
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
  $null=Home # best effort only; blank Home never aborts following
  Click-At 1105 1000; Click-At 1105 1000
  Start-Sleep -Seconds 15
  $s=Capture 'people_actual'
  # Both dedicated test accounts are friends. Follow the named leader, never independent matchmaking.
  if ($s.text -match 'Friends') { Click-Word $s '^Friends$'; Start-Sleep -Seconds 8; $s=Capture 'friends_actual' }
  Click-Word $s '^@?FluxTester42$'
  Start-Sleep -Seconds 10
  $s=Capture 'leader_profile'
  Click-Word $s '^Go$|^Join$|^Goto$'
  $deadline=(Get-Date).AddMinutes(3)
  do {
    Start-Sleep -Seconds 10
    $actual=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$env:MY_ID" -TimeoutSec 20
    $leader=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$env:OTHER_ID" -TimeoutSec 20
    if ($actual.shard -eq $target.shard -and $leader.shard -eq $target.shard -and (Public-Join)) { break }
  } while ((Get-Date) -lt $deadline)
  @{target=$target;follower=$actual;leader=$leader} | ConvertTo-Json -Depth 6 | Set-Content "$env:OUT\shared-room-evidence.json"
  Capture 'follower_room' | Out-Null
  $actual=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$env:MY_ID" -TimeoutSec 20
  if ($actual.shard -ne $target.shard -or $leader.shard -ne $target.shard -or -not (Public-Join)) { throw "Follow leader failed: expected $($target.shard), got $($actual.shard)" }
}
& "$PSScriptRoot\collect.ps1"
