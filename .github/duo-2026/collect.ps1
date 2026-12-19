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
  if ($Summary) { Get-Content (Join-Path $env:OUT 'room-digest.txt') | Select-Object -Last 60 | Write-Host }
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

# --- Trailer capture (once per runner): real in-game footage via ffmpeg gdigrab ---
try {
  $marker = 'D:\trailer-recorded.txt'
  $gamePid = [int](Get-Content D:\game.pid -ErrorAction SilentlyContinue)
  if (-not (Test-Path $marker) -and $gamePid -and (Get-Process -Id $gamePid -ErrorAction SilentlyContinue)) {
    Set-Content $marker '1'
    Invoke-WebRequest https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip -OutFile D:\ffmpeg.zip
    Expand-Archive D:\ffmpeg.zip D:\ffmpeg -Force
    $ff = (Get-ChildItem D:\ffmpeg -Recurse -Filter ffmpeg.exe | Select-Object -First 1).FullName
    New-Item -ItemType Directory "$env:OUT\video" -Force | Out-Null
    $rec = Start-Process $ff -ArgumentList "-y","-f","gdigrab","-framerate","60","-i","desktop","-t","95","-c:v","libx264","-preset","veryfast","-crf","18","-pix_fmt","yuv420p","$env:OUT\video\trailer-p$env:PLAYER.mp4" -PassThru -RedirectStandardError "$env:OUT\logs\ffmpeg-record.txt"
    Start-Sleep -Seconds 2
    & "$env:GITHUB_WORKSPACE\.github\duo-2026\runscript.ps1" -ProcId $gamePid -Script "front; look:600,0; hold:W,6; look:-900,60; hold:W,6; look:700,-40; hold:A,3; hold:D,6; look:-500,0; hold:W,8; tap:SPACE; hold:W,5; look:900,80; hold:S,4; look:-700,-60; hold:W,10; shot:trailer_end"
    $rec.WaitForExit()
    Write-Host "trailer footage: $((Get-Item "$env:OUT\video\trailer-p$env:PLAYER.mp4" -ErrorAction SilentlyContinue).Length) bytes"
  }
} catch { Write-Host "trailer capture failed: $_" }
