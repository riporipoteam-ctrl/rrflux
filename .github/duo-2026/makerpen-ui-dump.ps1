param([int]$ProcId, [string]$OutFile = 'D:\out\makerpen-ui.txt')
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory (Split-Path $OutFile) -Force | Out-Null

# Attach a small managed helper to the live Unity player through its already-loaded
# 2026patch IL2CPP API. The native patch writes the hierarchy on demand when this
# marker exists; keeping the trigger outside the game avoids brittle UI clicks.
$trigger = Join-Path $env:LOCALAPPDATA 'FluxRec\dump-makerpen-ui.txt'
New-Item -ItemType Directory (Split-Path $trigger) -Force | Out-Null
Set-Content -LiteralPath $trigger -Value 'MakerPen;Palette;Props;Spawnable;Grid;Item' -Encoding ascii

$log = Join-Path $env:GAME_DIR '2026patch.log'
$deadline = (Get-Date).AddMinutes(4)
do {
  Start-Sleep -Seconds 3
  if (Test-Path $log) {
    $lines = Select-String -Path $log -Pattern '^\[MakerPenUI\]' -ErrorAction SilentlyContinue | ForEach-Object Line
    if ($lines.Count -gt 0 -and ($lines | Select-String 'dump complete')) {
      $lines | Set-Content -LiteralPath $OutFile -Encoding utf8
      Remove-Item $trigger -Force -ErrorAction SilentlyContinue
      exit 0
    }
  }
} while ((Get-Date) -lt $deadline -and (Get-Process -Id $ProcId -ErrorAction SilentlyContinue))

if (Test-Path $log) {
  Select-String -Path $log -Pattern '^\[MakerPenUI\]' -ErrorAction SilentlyContinue | ForEach-Object Line | Set-Content -LiteralPath $OutFile -Encoding utf8
}
Remove-Item $trigger -Force -ErrorAction SilentlyContinue
exit 0
