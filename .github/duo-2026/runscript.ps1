param([int]$ProcId, [string]$Script, [string]$ShotDir = 'D:\out\shots')
# Tiny UI driver for the 2026 client duo test.
# Verbs (separated by ';' or newlines):
#   click:X,Y   left click at CLIENT coords of the game window (as measured on *_client.png shots)
#   rclick:X,Y  right click at client coords
#   sclick:X,Y  left click at SCREEN coords (as measured on *_screen.png shots)
#   type:TEXT   SendKeys text; {USER}/{PASS} are substituted from env DUO_USER/DUO_PASS after logging
#   key:KEYS    SendKeys key syntax, e.g. {ENTER} {ESC} {TAB}
#   hold:K,N    hold W/A/S/D/E/F/Q/R/SPACE/TAB/ESC for N seconds
#   wait:N      sleep N seconds
#   shot:NAME   save NAME_client.png (game client area) + NAME_screen.png
#   front       focus game window
#   look:DX,DY  relative mouse move (turns the camera in screen mode), sent in 20 small steps
#   move:X,Y    put the cursor at CLIENT coords without clicking
#   lclick      left click where the cursor is
#   tap:K       press+release one key from the hold table (W/A/S/D/E/F/Q/R/SPACE/TAB/ESC/ENTER)
New-Item -ItemType Directory $ShotDir -Force | Out-Null
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
if (-not ('WX' -as [type])) {
Add-Type @"
  using System; using System.Runtime.InteropServices;
  public class WX {
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr e);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
  }
"@
}
$VK = @{ W=0x57; A=0x41; S=0x53; D=0x44; F=0x46; E=0x45; Q=0x51; R=0x52; SPACE=0x20; TAB=0x09; ESC=0x1B; ENTER=0x0D }
function GameProc { Get-Process -Id $ProcId -ErrorAction SilentlyContinue }
function Hwnd { $p = GameProc; if ($p) { $p.Refresh(); return $p.MainWindowHandle } ; return [IntPtr]::Zero }
function Focus-Game {
  $h = Hwnd
  if ($h -ne [IntPtr]::Zero) { [WX]::ShowWindow($h, 9) | Out-Null; [WX]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 800 }
  else { Write-Host "WARN: game pid $ProcId has no window" }
}
function Client-Origin {
  $h = Hwnd; $pt = New-Object WX+POINT; $pt.X = 0; $pt.Y = 0
  if ($h -ne [IntPtr]::Zero) { [WX]::ClientToScreen($h, [ref]$pt) | Out-Null }
  return $pt
}
function Mouse-Click($sx, $sy, [switch]$Right) {
  Focus-Game
  [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point([int]$sx, [int]$sy)
  Start-Sleep -Milliseconds 300
  if ($Right) { $d = 0x0008; $u = 0x0010 } else { $d = 0x0002; $u = 0x0004 }
  [WX]::mouse_event($d, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 120
  [WX]::mouse_event($u, 0, 0, 0, [UIntPtr]::Zero)
}
function Hold-Key($keyName, $seconds) {
  $vk = $VK[$keyName.ToUpper()]
  if (-not $vk) { Write-Host "unknown hold key: $keyName"; return }
  Focus-Game
  [WX]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds ([int]([double]$seconds * 1000))
  [WX]::keybd_event([byte]$vk, 0, 0x0002, [UIntPtr]::Zero)
}
function Shot($name) {
  Focus-Game; Start-Sleep -Milliseconds 700
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($vs.X, $vs.Y, 0, 0, $bmp.Size)
  $bmp.Save("$ShotDir\${name}_screen.png", [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  $h = Hwnd
  if ($h -ne [IntPtr]::Zero) {
    $r = New-Object WX+RECT; [WX]::GetClientRect($h, [ref]$r) | Out-Null
    $o = Client-Origin
    $w = $r.R - $r.L; $hh = $r.B - $r.T
    if ($w -gt 0 -and $hh -gt 0) {
      $b2 = New-Object System.Drawing.Bitmap($w, $hh)
      $g2 = [System.Drawing.Graphics]::FromImage($b2)
      $g2.CopyFromScreen($o.X, $o.Y, 0, 0, $b2.Size)
      $b2.Save("$ShotDir\${name}_client.png", [System.Drawing.Imaging.ImageFormat]::Png)
      $g2.Dispose(); $b2.Dispose()
      Write-Host "saved $name (client ${w}x${hh} at $($o.X),$($o.Y); screen $($vs.Width)x$($vs.Height))"
      return
    }
  }
  Write-Host "saved $name (screen only)"
}
foreach ($action in ($Script -split "[;`n]")) {
  $action = $action.Trim(); if (-not $action -or $action.StartsWith('#')) { continue }
  $parts = $action -split ':', 2
  $verb = $parts[0].Trim(); $arg = if ($parts.Count -gt 1) { $parts[1] } else { '' }
  Write-Host ">> $verb : $arg"
  $arg = $arg.Replace('{USER}', [string]$env:DUO_USER).Replace('{PASS}', [string]$env:DUO_PASS)
  switch ($verb) {
    'click'  { $xy = $arg -split ','; $o = Client-Origin; Mouse-Click ($o.X + [int]$xy[0]) ($o.Y + [int]$xy[1]); Start-Sleep -Seconds 2 }
    'rclick' { $xy = $arg -split ','; $o = Client-Origin; Mouse-Click ($o.X + [int]$xy[0]) ($o.Y + [int]$xy[1]) -Right; Start-Sleep -Seconds 2 }
    'sclick' { $xy = $arg -split ','; Mouse-Click ([int]$xy[0]) ([int]$xy[1]); Start-Sleep -Seconds 2 }
    'type'   { Focus-Game; $e = $arg -replace '([+^%~(){}\[\]])', '{$1}'; [System.Windows.Forms.SendKeys]::SendWait($e); Start-Sleep -Seconds 1 }
    'key'    { Focus-Game; [System.Windows.Forms.SendKeys]::SendWait($arg); Start-Sleep -Seconds 2 }
    'hold'   { $hp = $arg -split ','; Hold-Key $hp[0].Trim() $hp[1].Trim(); Start-Sleep -Seconds 1 }
    'wait'   { Start-Sleep -Seconds ([int]$arg) }
    'shot'   { Shot $arg.Trim() }
    'front'  { Focus-Game }
    'look'   { $d = $arg -split ','; Focus-Game; $dx = [int]$d[0]; $dy = [int]$d[1]
               for ($k = 0; $k -lt 20; $k++) { [WX]::mouse_event(0x0001, [int]($dx / 20), [int]($dy / 20), 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 25 }
               Start-Sleep -Seconds 1 }
    'move'   { $xy = $arg -split ','; $o = Client-Origin; Focus-Game; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(($o.X + [int]$xy[0]), ($o.Y + [int]$xy[1])); Start-Sleep -Milliseconds 500 }
    'lclick' { Focus-Game; [WX]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 120; [WX]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Seconds 2 }
    'tap'    { Hold-Key $arg.Trim() 0.15; Start-Sleep -Seconds 1 }
    'quit'   { Write-Host "killing game pid $ProcId (simulated player leave)"; Stop-Process -Id $ProcId -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2 }
    default  { Write-Host "unknown verb: $verb" }
  }
}
Write-Host "script done for pid $ProcId"
