# Radio Update 50 duo proof (NATIVE Radio prop, tracks 42-50).
# Run AFTER proof.ps1 -Phase Room (Rec Center join first, both players).
# Surface: Dorm/RecCenter Radio prop menu (next/prev only, now-playing
# "42/50: FLUX FM" .. "50/50: NORTH POLE FM"). NOT Settings > Visuals.
# Desktop grab/menu input is unproven: this script is ctl-assisted.
# Operator (ci/duo-ctl, live shots): go Dorm, grab Radio prop, open menu,
# prev-wrap 1->50 then prev 50..42 (or next 41->42..50). Script asserts
# patch-log probe/extension/detection/pick/playing per station and
# screenshots as each station starts. One run budget; do not blind re-roll.
# P1+P2 both default-ON candidate: P2 = sync witness (same station log).
param([int]$StationTimeoutSec = 180)
$ErrorActionPreference = 'Stop'
$procId = [int](Get-Content D:\game.pid)
. "$PSScriptRoot\runscript.ps1" -ProcId $procId -Script ''
$script:seq = 2000
$stations = @(
  @{id=42; name='FLUX FM'; dur=1987.0}, @{id=43; name='NEON FM'; dur=2003.4},
  @{id=44; name='F-ROCK'; dur=2003.0}, @{id=45; name='LOBBY CLASSICS'; dur=1987.1},
  @{id=46; name='VELVET FM'; dur=1808.5}, @{id=47; name='STROBE FM'; dur=1632.7},
  @{id=48; name='PERREO FM'; dur=1795.1}, @{id=49; name='RIMO CTRL FM'; dur=1811.0},
  @{id=50; name='NORTH POLE FM'; dur=2632.6}
)
function Capture([string]$Name) {
  $script:seq++
  $name = ('radio_{0:D3}_{1}' -f $script:seq, $Name)
  Shot $name
  return $name
}
function PatchLog {
  foreach ($p in @("$env:GAME_DIR\2026patch.log","$env:GAME_DIR\FluxRec_2026patch.log",
                   "$env:LOCALAPPDATA\FluxRec\FluxRec_2026patch.log")) {
    if (Test-Path $p) { return (Get-Content $p -Raw -ErrorAction SilentlyContinue) }
  }
  return ''
}
function Wait-Log([string]$Pattern, [int]$TimeoutSec, [string]$What) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $log = PatchLog
    if ($log -match '\[Radio\] probe FAILED') { throw "Native probe FAILED - see radio-digest; do not guess names/RVAs" }
    if ($log -match '\[Radio\] resolve (missing|failed)') { throw 'Audio resolve failure - stop slice' }
    if ($log -match '\[Radio\] stream failed') { throw 'Station stream failed' }
    if ($log -match '\[Radio\] buffer timeout') { throw 'Station buffer timeout' }
    $m = [regex]::Matches($log, $Pattern)
    if ($m.Count) { return $m[$m.Count-1] }
    Start-Sleep -Seconds 5
  }
  throw "Timeout ${TimeoutSec}s waiting for $What (ctl: Dorm -> grab Radio -> menu -> prev/next)"
}
$checks = [ordered]@{}
try {
  $null = Capture 'native_start'
  $null = Wait-Log '\[Radio\] enabled by .*NATIVE Radio prop' 120 'native radio enabled'
  $null = Wait-Log '\[Radio\] probe fields tracks=' 120 'native probe fields'
  $null = Wait-Log '\[Radio\] native EXTENDED tracks 41->50' 180 'native extension 41->50 (enter Dorm/RecCenter with a Radio prop)'
  $checks['native_extended'] = 'pass'
  $null = Capture 'native_extended'
  foreach ($st in $stations) {
    $null = Wait-Log "\[Radio\] native station detected track=$($st.id) " $StationTimeoutSec "station $($st.id) detection (ctl cycle menu to $($st.id)/50 $($st.name))"
    $playing = Wait-Log "\[Radio\] playing $($st.id) .*?len=([0-9.]+)" $StationTimeoutSec "station $($st.id) playing"
    $len = [double]$playing.Groups[1].Value
    if ([math]::Abs($len - $st.dur) -gt 5) { throw "Station $($st.id) len=$len != manifest dur=$($st.dur)" }
    if ((PatchLog) -notmatch "\[Radio\] pick $($st.id) .*pos=") { throw "Station $($st.id): pick line absent" }
    $null = Capture "station_$($st.id)"
    $checks["station_$($st.id)"] = "pass len=$len"
  }
  # Native regression + boundary: operator cycles back to a native track.
  $null = Wait-Log '\[Radio\] native back to track=' $StationTimeoutSec 'native track regression (ctl cycle to 1/50 Sport Funk)'
  $null = Capture 'native_regression'
  $checks['native_regression'] = 'pass'
} catch {
  $checks['fatal'] = $_.Exception.Message
  try { $null = Capture 'failed' } catch {}
  $checks | ConvertTo-Json | Set-Content (Join-Path $env:OUT 'radio-checks.json')
  & "$PSScriptRoot\collect.ps1"
  throw
}
$checks | ConvertTo-Json | Set-Content (Join-Path $env:OUT 'radio-checks.json')
& "$PSScriptRoot\collect.ps1" -Summary
Write-Host "native radio proof done: $($checks | ConvertTo-Json -Compress)"
