param([int]$ProcId, [string]$Script, [string]$ShotDir = 'D:\out\shots')
# Tiny UI driver for the 2026 client duo test.
# Verbs (separated by ';' or newlines):
#   click:X,Y   left click at CLIENT coords of the game window
#   rclick:X,Y  right click at client coords
#   sclick:X,Y  left click at SCREEN coords
#   type:TEXT   SendKeys text; {USER}/{PASS} are substituted from env
#   key:KEYS    SendKeys key syntax
#   hold:K,N    hold W/A/S/D/E/F/Q/R/M/SPACE/TAB/ESC for N seconds
#   wait:N      sleep N seconds
#   shot:NAME   save client + screen screenshots
#   front       focus game window
#   tap:K       press+release one key from the hold table
#   waitjoin:N  poll 5s up to N for loaded room detail (orange header +
#               orange JOIN PUBLIC ROOM button at 497,714, pixel-checked
#               vs v2 shots 16 blank / 19 loaded); click JOIN only then.
#               Logs waitjoin found/timeout to drill-log.txt; on timeout
#               NO click (blind JOIN click was the v2 failure).
#   retryclick:N poll 5s up to N for RecNet summer RETRY screen (light-
#               blue bg at 200,200 + orange button at 800,865, pixel-
#               checked vs v2 shot 35; profile/detail orange bars fail
#               the bg check); click RETRY 960,865 only then, else log
#               retryclick not_found and click nothing.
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
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr e);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
  }
"@
}
$VK = @{ W=0x57; A=0x41; S=0x53; D=0x44; F=0x46; E=0x45; Q=0x51; R=0x52; M=0x4D; SPACE=0x20; TAB=0x09; ESC=0x1B; ENTER=0x0D }
function GameProc { Get-Process -Id $ProcId -ErrorAction SilentlyContinue }
function Hwnd { $p = GameProc; if ($p) { $p.Refresh(); return $p.MainWindowHandle } ; return [IntPtr]::Zero }
function Focus-Game { $h=Hwnd; if ($h -ne [IntPtr]::Zero) { [WX]::ShowWindow($h,9)|Out-Null; [WX]::SetForegroundWindow($h)|Out-Null; Start-Sleep -Milliseconds 800 } }
function Client-Origin { $h=Hwnd; $pt=New-Object WX+POINT; if ($h -ne [IntPtr]::Zero) { [WX]::ClientToScreen($h,[ref]$pt)|Out-Null }; return $pt }
function Mouse-Click($sx,$sy,[switch]$Right) { Focus-Game; [System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point([int]$sx,[int]$sy); Start-Sleep -Milliseconds 300; if($Right){$d=8;$u=16}else{$d=2;$u=4}; [WX]::mouse_event($d,0,0,0,[UIntPtr]::Zero); if($Right){Start-Sleep -Milliseconds 700}else{Start-Sleep -Milliseconds 120}; [WX]::mouse_event($u,0,0,0,[UIntPtr]::Zero) }
function Hold-Key($keyName,$seconds) { $vk=$VK[$keyName.ToUpper()]; if(-not $vk){Write-Host "unknown hold key: $keyName";return}; Focus-Game; [WX]::keybd_event([byte]$vk,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds ([int]([double]$seconds*1000)); [WX]::keybd_event([byte]$vk,0,2,[UIntPtr]::Zero) }
function Shot($name) { Focus-Game; Start-Sleep -Milliseconds 700; $vs=[System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object System.Drawing.Bitmap($vs.Width,$vs.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($vs.X,$vs.Y,0,0,$bmp.Size); $bmp.Save("$ShotDir\${name}_screen.png",[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose();$bmp.Dispose(); $h=Hwnd; if($h -ne [IntPtr]::Zero){$r=New-Object WX+RECT;[WX]::GetClientRect($h,[ref]$r)|Out-Null;$o=Client-Origin;$w=$r.R-$r.L;$hh=$r.B-$r.T;if($w -gt 0 -and $hh -gt 0){$b=New-Object System.Drawing.Bitmap($w,$hh);$g2=[System.Drawing.Graphics]::FromImage($b);$g2.CopyFromScreen($o.X,$o.Y,0,0,$b.Size);$b.Save("$ShotDir\${name}_client.png",[System.Drawing.Imaging.ImageFormat]::Png);$g2.Dispose();$b.Dispose()}} }

function Client-Pixel($x,$y) { $o=Client-Origin; $bmp=New-Object System.Drawing.Bitmap(1,1); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($o.X+[int]$x,$o.Y+[int]$y,0,0,(New-Object System.Drawing.Size(1,1))); $c=$bmp.GetPixel(0,0); $g.Dispose(); $bmp.Dispose(); return $c }
function Is-OrangeBtn($c) { return ($c.R -gt 200 -and $c.G -ge 40 -and $c.G -le 150 -and $c.B -lt 90) }
function Is-HeaderOrange($c) { return ($c.R -gt 200 -and $c.G -ge 120 -and $c.G -le 190 -and $c.B -ge 40 -and $c.B -le 110) }
function Is-RetryBlue($c) { return ($c.R -ge 140 -and $c.R -le 200 -and $c.G -ge 175 -and $c.G -le 220 -and $c.B -ge 190 -and $c.B -le 230) }
function Drill-Log($msg) { "$((Get-Date).ToUniversalTime().ToString('o')) $msg game_alive=$([bool](GameProc))" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host }
function Wait-Join($timeout) { Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt [int]$timeout){ if((Is-HeaderOrange (Client-Pixel 1000 60)) -and (Is-OrangeBtn (Client-Pixel 497 714))){ Drill-Log "waitjoin found elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_join_497_714"; $o=Client-Origin; Mouse-Click ($o.X+497) ($o.Y+714); Start-Sleep -Seconds 2; return }; Start-Sleep -Seconds 5 }; Drill-Log "waitjoin timeout_s=$timeout join_not_visible_no_click" }
function Retry-Click($timeout) { Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt [int]$timeout){ if((Is-RetryBlue (Client-Pixel 200 200)) -and (Is-OrangeBtn (Client-Pixel 800 865))){ Drill-Log "retryclick found elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_retry_960_865"; $o=Client-Origin; Mouse-Click ($o.X+960) ($o.Y+865); Start-Sleep -Seconds 2; return }; Start-Sleep -Seconds 5 }; Drill-Log "retryclick not_found_timeout_s=$timeout no_click" }
foreach($action in ($Script -split "[;`n]")){ $action=$action.Trim();if(-not $action -or $action.StartsWith('#')){continue};$parts=$action -split ':',2;$verb=$parts[0].Trim();$arg=if($parts.Count -gt 1){$parts[1]}else{''};$arg=$arg.Replace('{USER}',[string]$env:DUO_USER).Replace('{PASS}',[string]$env:DUO_PASS);if ($verb -eq 'type' -or $verb -eq 'key') { Write-Host ">> $verb : [redacted]" } else { Write-Host ">> $verb : $arg" };switch($verb){
'click'{$xy=$arg -split ',';$o=Client-Origin;Mouse-Click ($o.X+[int]$xy[0]) ($o.Y+[int]$xy[1]);Start-Sleep -Seconds 2}
'rclick'{$xy=$arg -split ',';$o=Client-Origin;Mouse-Click ($o.X+[int]$xy[0]) ($o.Y+[int]$xy[1]) -Right;Start-Sleep -Seconds 2}
'type'{Focus-Game;$e=$arg -replace '([+^%~(){}\[\]])','{$1}';[System.Windows.Forms.SendKeys]::SendWait($e);Start-Sleep -Seconds 1}
'key'{Focus-Game;[System.Windows.Forms.SendKeys]::SendWait($arg);Start-Sleep -Seconds 2}
'hold'{$hp=$arg -split ',';Hold-Key $hp[0].Trim() $hp[1].Trim();Start-Sleep -Seconds 1}
'tap'{Hold-Key $arg.Trim() 0.15;Start-Sleep -Seconds 1}
'scroll'{$sp=$arg -split ',';$o=Client-Origin;Focus-Game;[System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(($o.X+[int]$sp[0]),($o.Y+[int]$sp[1]));Start-Sleep -Milliseconds 300;for($i=0;$i -lt [int]$sp[2];$i++){[WX]::mouse_event(0x0800,0,0,[uint32]4294967176,[UIntPtr]::Zero);Start-Sleep -Milliseconds 150};Start-Sleep -Seconds 2}

'drag'{$dp=$arg -split ',';$dx=[int]$dp[0];$dy=[int]$dp[1];$secs=[double]$dp[2];Focus-Game;$o=Client-Origin;$r2=New-Object WX+RECT;[WX]::GetClientRect((Hwnd),[ref]$r2)|Out-Null;$sx=$o.X+[int](($r2.R-$r2.L)/2);$sy=$o.Y+[int](($r2.B-$r2.T)/2);[System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point($sx,$sy);Start-Sleep -Milliseconds 300;[WX]::mouse_event(8,0,0,0,[UIntPtr]::Zero);$steps=[Math]::Max(10,[int]($secs*20));for($i=1;$i -le $steps;$i++){[System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(($sx+[int]($dx*$i/$steps)),($sy+[int]($dy*$i/$steps)));Start-Sleep -Milliseconds ([int]($secs*1000/$steps))};[WX]::mouse_event(16,0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 500}
'resize'{$rp=$arg -split ',';$h=Hwnd;if($h -ne [IntPtr]::Zero){[WX]::ShowWindow($h,9)|Out-Null;[WX]::SetWindowPos($h,[IntPtr]::Zero,0,0,[int]$rp[0],[int]$rp[1],0x0040)|Out-Null};Start-Sleep -Seconds 3}
'minimize'{$h=Hwnd;$before=[bool](GameProc);$t=(Get-Date).ToUniversalTime().ToString('o');[WX]::ShowWindow($h,6)|Out-Null;Start-Sleep -Seconds ([int]$arg);$alive=[bool](GameProc);"$t minimize pid=$ProcId seconds=$arg alive_before=$before alive_after=$alive" | Tee-Object -FilePath "$env:OUT\minimize-evidence.txt" -Append | Write-Host;Focus-Game;if(-not $alive){throw 'Game exited while minimized during loading'}}
'wait'{Start-Sleep -Seconds ([int]$arg)}
'waitjoin'{Wait-Join $arg}
'retryclick'{Retry-Click $arg}
'shot'{Shot $arg.Trim()}
'front'{Focus-Game}
'blockcf'{$hosts="$env:WINDIR\System32\drivers\etc\hosts"; $names=@('ns','api','auth','rooms','match','econ','clubs','cards','www','fluxrec-api','ai','api-dev','img') | ForEach-Object { "$_.ripo-ripoteam.workers.dev" }; $lines=$names | ForEach-Object { "127.0.0.1 $_ #FLUX-LANE-B-DRILL" }; Add-Content -Path $hosts -Value $lines; ipconfig /flushdns | Out-Null; $ini=''; try{$ini=(Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain' | ForEach-Object {$_.Line}) -join ' '}catch{}; "$((Get-Date).ToUniversalTime().ToString('o')) blockcf hosts_added=$($lines.Count) game_alive=$([bool](GameProc)) ini=[$ini]" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host; Start-Sleep -Seconds 2}
'unblockcf'{$hosts="$env:WINDIR\System32\drivers\etc\hosts"; $keep=Get-Content $hosts | Where-Object { $_ -notmatch 'FLUX-LANE-B-DRILL' }; Set-Content -Path $hosts -Value $keep; ipconfig /flushdns | Out-Null; "$((Get-Date).ToUniversalTime().ToString('o')) unblockcf game_alive=$([bool](GameProc))" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host; Start-Sleep -Seconds 2}
'drillmark'{$ini=''; try{$ini=(Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain' | ForEach-Object {$_.Line}) -join ' '}catch{}; "$((Get-Date).ToUniversalTime().ToString('o')) drillmark $($arg.Trim()) game_alive=$([bool](GameProc)) ini=[$ini]" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host}

}}
Write-Host "script done for pid $ProcId"

