# Radio Update 50 duo proof (Settings > Visuals "Flux Radio" card).
# Run AFTER proof.ps1 -Phase Room (Rec Center join first, both players)
# and proof.ps1 -Phase Features. One ctl-assisted run budget: steer off
# live shots via ci/duo-ctl if OCR misses; do not blind re-roll.
#   P1: radio.txt seeded "1" pre-launch (workflow seed step, see RADIO-DUO.md)
#   P2: no radio.txt, no env = default-off control
# Pass evidence = screenshots + [Radio] log lines (collect.ps1 radio-digest),
# never CI green alone. Criteria: SHIP-CHECKLIST.md section 3.
param([int]$StationTimeoutSec = 120)
$ErrorActionPreference = 'Stop'
$procId = [int](Get-Content D:\game.pid)
. "$PSScriptRoot\runscript.ps1" -ProcId $procId -Script ''
$script:seq = 2000
$stations = @(
  @{id=42; name='FLUX FM';        token='FLUX';  dur=1987.0},
  @{id=43; name='NEON FM';        token='NEON';  dur=2003.4},
  @{id=44; name='F-ROCK';         token='F-ROCK';dur=2003.0},
  @{id=45; name='LOBBY CLASSICS'; token='LOBBY'; dur=1987.1},
  @{id=46; name='VELVET FM';      token='VELVET';dur=1808.5},
  @{id=47; name='STROBE FM';      token='STROBE';dur=1632.7},
  @{id=48; name='PERREO FM';      token='PERREO';dur=1795.1},
  @{id=49; name='RIMO CTRL FM';   token='RIMO';  dur=1811.0},
  @{id=50; name='NORTH POLE FM';  token='NORTH'; dur=2632.6}
)
function Capture([string]$Name) {
  $script:seq++
  $name = ('radio_{0:D3}_{1}' -f $script:seq, $Name)
  Shot $name
  $path = Join-Path $ShotDir "${name}_client.png"
  $raw = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\ocr.ps1" -Path $path
  if ($LASTEXITCODE -ne 0) { throw "OCR failed: $raw" }
  $r = ($raw -join "`n") | ConvertFrom-Json
  $r | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $env:OUT "$name.json")
  return $r
}
function PatchLog {
  foreach ($p in @("$env:GAME_DIR\2026patch.log","$env:GAME_DIR\FluxRec_2026patch.log",
                   "$env:LOCALAPPDATA\FluxRec\FluxRec_2026patch.log")) {
    if (Test-Path $p) { return (Get-Content $p -Raw -ErrorAction SilentlyContinue) }
  }
  return ''
}
function Open-Visuals {
  # Same proven route as proof.ps1 ultra_pressable: settings gear, then Visuals tab.
  $o = Client-Origin; Mouse-Click ($o.X+1705) ($o.Y+1000); Start-Sleep -Seconds 2
  Mouse-Click ($o.X+1705) ($o.Y+1000); Start-Sleep -Seconds 8
  $s = Capture 'settings'
  $w = $s.words | Where-Object { $_.text -match '^Visuals$' -and $_.y -ge 100 -and $_.y -le 200 } | Select-Object -First 1
  if (-not $w) { throw 'Visuals tab not visible in Settings (see radio_*_settings shot)' }
  Mouse-Click ($o.X+[int]($w.x+$w.w/2)) ($o.Y+[int]($w.y+$w.h/2)); Start-Sleep -Seconds 10
  return (Capture 'visuals')
}
function Find-Station($Screen, $St) {
  # Card is cloned under Graphics Quality; exact Y unknown until first shot,
  # so search below the Visuals tab row and scroll the page if absent.
  for ($scroll = 0; $scroll -lt 6; $scroll++) {
    $w = $Screen.words | Where-Object { $_.text -match [regex]::Escape($St.token) -and $_.y -gt 200 } |
         Sort-Object y | Select-Object -First 1
    if ($w) { return @{screen=$Screen; word=$w} }
    $o = Client-Origin; Focus-Game
    [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(($o.X+960),($o.Y+600))
    Start-Sleep -Milliseconds 300
    for ($i=0; $i -lt 5; $i++) { [WX]::mouse_event(0x0800,0,0,[uint32]4294967176,[UIntPtr]::Zero); Start-Sleep -Milliseconds 150 }
    Start-Sleep -Seconds 3
    $Screen = Capture ("visuals_scroll_$($St.id)_$scroll")
  }
  return $null
}
$checks = [ordered]@{}
try {
  $s = Open-Visuals
  if ($env:PLAYER -eq '2') {
    # Default-off control: no card, no stations, disabled log, nothing after.
    $null = Capture 'control_visuals'
    if ($s.text -match 'Flux\s*Radio' -or $s.text -match 'FLUX FM|NEON FM|NORTH POLE') {
      throw 'P2 control shows radio card/stations with radio.txt absent'
    }
    $log = PatchLog
    if ($log -notmatch '\[Radio\] disabled \(default\)') { throw 'P2 log lacks [Radio] disabled (default)' }
    if ($log -match '\[Radio\] (pick|playing|enabled)') { throw 'P2 log has radio activity after disabled' }
    $checks['p2_default_off_control'] = 'pass'
  } else {
    if ($s.text -notmatch 'Flux\s*Radio') {
      # Card may be below the fold: one scroll sweep before failing.
      $found = Find-Station $s $stations[0]
      if (-not $found) { throw 'P1 Flux Radio card/station 42 not found in Settings > Visuals' }
      $s = $found.screen
    }
    $null = Capture 'card'
    $log = PatchLog
    if ($log -notmatch '\[Radio\] enabled by radio\.txt') { throw 'P1 log lacks [Radio] enabled by radio.txt' }
    if ($log -notmatch '\[Radio\] (Flux Radio card built|adopted existing Flux Radio card)') {
      throw 'P1 log lacks card built/adopted line'
    }
    $checks['p1_card'] = 'pass'
    foreach ($st in $stations) {
      $found = Find-Station $s $st
      if (-not $found) { throw "Station $($st.id) $($st.name) not visible (scroll sweep exhausted)" }
      $w = $found.word; $o = Client-Origin
      # Click the option label centre; title must then show the station.
      Mouse-Click ($o.X+[int]($w.x+$w.w/2)) ($o.Y+[int]($w.y+$w.h/2))
      $deadline = (Get-Date).AddSeconds($StationTimeoutSec); $playing = $null
      while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 5
        $log = PatchLog
        if ($log -match "\[Radio\] resolve (missing|failed)") { throw "Radio resolve failure at station $($st.id) - stop slice, do not guess RVAs" }
        if ($log -match "\[Radio\] stream failed") { throw "Station $($st.id) stream failed" }
        if ($log -match "\[Radio\] buffer timeout") { throw "Station $($st.id) buffer timeout (stays off)" }
        $m = [regex]::Matches($log, "\[Radio\] playing $($st.id) .*?len=([0-9.]+)")
        if ($m.Count) { $playing = $m[$m.Count-1]; break }
      }
      if (-not $playing) { throw "Station $($st.id) $($st.name): no [Radio] playing within ${StationTimeoutSec}s" }
      $len = [double]$playing.Groups[1].Value
      if ([math]::Abs($len - $st.dur) -gt 5) { throw "Station $($st.id) len=$len != manifest dur=$($st.dur)" }
      if ($log -notmatch "\[Radio\] pick $($st.id) .*pos=") { throw "Station $($st.id): pick line absent" }
      $s = Capture "station_$($st.id)"
      $checks["station_$($st.id)"] = "pass len=$len"
    }
    # Switch/Off: click Off, expect pick Off / off line, game unaffected.
    $found = Find-Station $s @{id=0; token='Off'}
    if ($found) {
      $w = $found.word; $o = Client-Origin
      Mouse-Click ($o.X+[int]($w.x+$w.w/2)) ($o.Y+[int]($w.y+$w.h/2)); Start-Sleep -Seconds 5
      if ((PatchLog) -notmatch '\[Radio\] (pick Off|off \()') { throw 'Off click produced no [Radio] off line' }
      $null = Capture 'off'
      $checks['switch_off'] = 'pass'
    } else { $checks['switch_off'] = 'UNPROVEN: Off option not found by OCR - steer via ctl' }
  }
} catch {
  $checks['fatal'] = $_.Exception.Message
  try { $null = Capture 'failed' } catch {}
  $checks | ConvertTo-Json | Set-Content (Join-Path $env:OUT 'radio-checks.json')
  & "$PSScriptRoot\collect.ps1"
  throw
}
$checks | ConvertTo-Json | Set-Content (Join-Path $env:OUT 'radio-checks.json')
& "$PSScriptRoot\collect.ps1" -Summary
Write-Host "radio proof done: $($checks | ConvertTo-Json -Compress)"
