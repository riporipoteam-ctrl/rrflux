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
# Phase0 holiday-market verbs (2026-12-25; all coords CLIENT 1920x1080):
#   look:DX,DY  relative mouse move in 20 steps (camera turn), restored
#               from rrflux runscript; cumulative rounding so the total
#               is exactly DX,DY (old truncating dx/20 lost small moves)
#   move:X,Y    cursor to client coords, no click (restored)
#   lclick      left click at cursor (restored); lclick:X,Y moves first
#   sclick:X,Y  left click at SCREEN coords (header promised it, v3 had
#               no case for it; restored)
#   lhold:X,Y,S   SendInput left button down at X,Y, hold S secs, up
#   rhold:X,Y,S   SendInput right button down at X,Y, hold S secs, up
#                 (Maker Pen palette probe: rhold:960,540,2; synthetic
#                 mouse_event rclick never opened the palette)
#   ldrag:X1,Y1,X2,Y2,S  SendInput left down at X1,Y1, stepped absolute
#                 moves to X2,Y2 over S secs, up (gizmo/placement drag)
#   waitpixel:X,Y,R,G,B,TOL,TIMEOUT  poll 1s up to TIMEOUT secs for the
#                 client pixel at X,Y to match R,G,B within TOL per
#                 channel; logs waitpixel found/timeout + actual RGB to
#                 drill-log.txt; never clicks. Generic form of waitjoin.
# Unknown verbs now log "unknown verb" + drill-log line instead of
# silently no-oping (v3 had no default case).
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
if (-not ('WXI' -as [type])) {
Add-Type @"
  using System; using System.Runtime.InteropServices;
  // SendInput mouse injection (Phase0). Separate class from WX so a
  // session that already loaded the old WX still gets these methods.
  public class WXI {
    [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
    [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
    // One SendInput mouse event at absolute SCREEN coords. flags carries
    // only the button part (LEFTDOWN 0x0002, LEFTUP 0x0004, RIGHTDOWN
    // 0x0008, RIGHTUP 0x0010, or 0 for move-only); MOVE|ABSOLUTE|
    // VIRTUALDESK (0x0001|0x8000|0x4000) is added here so the position
    // travels with the button event. Returns events inserted (want 1).
    public static uint SendMouseAbs(uint flags, int sx, int sy) {
      int vx = GetSystemMetrics(76); int vy = GetSystemMetrics(77);
      int vw = GetSystemMetrics(78); int vh = GetSystemMetrics(79);
      if (vw < 2) vw = 2; if (vh < 2) vh = 2;
      INPUT[] inp = new INPUT[1];
      inp[0].type = 0;
      inp[0].u.mi.dx = (int)((sx - vx) * 65535.0 / (vw - 1));
      inp[0].u.mi.dy = (int)((sy - vy) * 65535.0 / (vh - 1));
      inp[0].u.mi.dwFlags = flags | 0x0001 | 0x8000 | 0x4000;
      return SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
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
function Drill-Log($msg) { $line="$((Get-Date).ToUniversalTime().ToString('o')) $msg game_alive=$([bool](GameProc))"; Write-Host $line; if($env:OUT){ $line | Add-Content -Path "$env:OUT\drill-log.txt" } }
function Wait-Join($timeout) { Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt [int]$timeout){ if((Is-HeaderOrange (Client-Pixel 1000 60)) -and (Is-OrangeBtn (Client-Pixel 497 714))){ Drill-Log "waitjoin found elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_join_497_714"; $o=Client-Origin; Mouse-Click ($o.X+497) ($o.Y+714); Start-Sleep -Seconds 2; return }; Start-Sleep -Seconds 5 }; Drill-Log "waitjoin timeout_s=$timeout join_not_visible_no_click" }
function Retry-Click($timeout) { Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt [int]$timeout){ if((Is-RetryBlue (Client-Pixel 200 200)) -and (Is-OrangeBtn (Client-Pixel 800 865))){ Drill-Log "retryclick found elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_retry_960_865"; $o=Client-Origin; Mouse-Click ($o.X+960) ($o.Y+865); Start-Sleep -Seconds 2; return }; Start-Sleep -Seconds 5 }; Drill-Log "retryclick not_found_timeout_s=$timeout no_click" }
function Send-MouseAbs($flags,$sx,$sy) { $n=[WXI]::SendMouseAbs([uint32]$flags,[int]$sx,[int]$sy); if($n -ne 1){ Write-Host "WARN SendInput flags=$flags at screen $sx,$sy inserted=$n (expected 1; blocked/UIPI?)" }; return [int]$n }
function Mouse-Hold($x,$y,$seconds,[switch]$Right) { if([double]$seconds -lt 0){ Write-Host "bad hold secs '$seconds'"; return }; Focus-Game; $o=Client-Origin; $sx=$o.X+[int]$x; $sy=$o.Y+[int]$y; if($Right){$d=0x0008;$u=0x0010;$name='rhold'}else{$d=0x0002;$u=0x0004;$name='lhold'}; $sent=Send-MouseAbs 0 $sx $sy; Start-Sleep -Milliseconds 300; $sent+=Send-MouseAbs $d $sx $sy; try{ Start-Sleep -Milliseconds ([int]([double]$seconds*1000)) } finally { $sent+=Send-MouseAbs $u $sx $sy }; Drill-Log "$name x=$x y=$y secs=$seconds sendinput_inserted=$sent/3" }
function Mouse-LDrag($x1,$y1,$x2,$y2,$seconds) { if([double]$seconds -le 0){ Write-Host "bad ldrag secs '$seconds'"; return }; Focus-Game; $o=Client-Origin; $sx=$o.X+[int]$x1; $sy=$o.Y+[int]$y1; $ex=$o.X+[int]$x2; $ey=$o.Y+[int]$y2; $sent=Send-MouseAbs 0 $sx $sy; Start-Sleep -Milliseconds 300; $sent+=Send-MouseAbs 0x0002 $sx $sy; $steps=[Math]::Max(10,[int]([double]$seconds*20)); try{ for($i=1;$i -le $steps;$i++){ $sent+=Send-MouseAbs 0 ($sx+[int](($ex-$sx)*$i/$steps)) ($sy+[int](($ey-$sy)*$i/$steps)); Start-Sleep -Milliseconds ([int]([double]$seconds*1000/$steps)) } } finally { $sent+=Send-MouseAbs 0x0004 $ex $ey }; Drill-Log "ldrag x1=$x1 y1=$y1 x2=$x2 y2=$y2 secs=$seconds steps=$steps sendinput_inserted=$sent/$($steps+3)" }
function Wait-Pixel($x,$y,$r,$g,$b,$tol,$timeout) { if([double]$timeout -lt 0 -or [int]$tol -lt 0){ Write-Host "bad waitpixel tol/timeout '$tol/$timeout'"; return }; Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($true){ $c=Client-Pixel $x $y; if([Math]::Abs([int]$c.R-[int]$r) -le [int]$tol -and [Math]::Abs([int]$c.G-[int]$g) -le [int]$tol -and [Math]::Abs([int]$c.B-[int]$b) -le [int]$tol){ Drill-Log "waitpixel found x=$x y=$y want=$r,$g,$b tol=$tol got=$($c.R),$($c.G),$($c.B) elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; if($sw.Elapsed.TotalSeconds -ge [double]$timeout){ Drill-Log "waitpixel timeout_s=$timeout x=$x y=$y want=$r,$g,$b tol=$tol last=$($c.R),$($c.G),$($c.B) no_click"; return }; Start-Sleep -Seconds 1 } }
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
'look'{$d=$arg -split ',';if($d.Count -ne 2){Write-Host "bad look arg '$arg' want DX,DY"}else{Focus-Game;$dx=[int]$d[0];$dy=[int]$d[1];$px=0;$py=0;for($k=1;$k -le 20;$k++){$nx=[int][Math]::Round($dx*$k/20);$ny=[int][Math]::Round($dy*$k/20);[WX]::mouse_event(0x0001,($nx-$px),($ny-$py),0,[UIntPtr]::Zero);$px=$nx;$py=$ny;Start-Sleep -Milliseconds 25}};Start-Sleep -Seconds 1}
'move'{$xy=$arg -split ',';if($xy.Count -ne 2){Write-Host "bad move arg '$arg' want X,Y"}else{$o=Client-Origin;Focus-Game;[System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(($o.X+[int]$xy[0]),($o.Y+[int]$xy[1]));Start-Sleep -Milliseconds 500}}
'lclick'{$bad=$false;if($arg.Trim()){$xy=$arg -split ',';if($xy.Count -ne 2){Write-Host "bad lclick arg '$arg' want X,Y or no arg";$bad=$true}else{Focus-Game;$o=Client-Origin;[System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(($o.X+[int]$xy[0]),($o.Y+[int]$xy[1]));Start-Sleep -Milliseconds 300}};if(-not $bad){Focus-Game;[WX]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 120;[WX]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)};Start-Sleep -Seconds 2}
'sclick'{$xy=$arg -split ',';if($xy.Count -ne 2){Write-Host "bad sclick arg '$arg' want X,Y"}else{Mouse-Click ([int]$xy[0]) ([int]$xy[1]);Start-Sleep -Seconds 2}}
'lhold'{$hp=$arg -split ',';if($hp.Count -ne 3){Write-Host "bad lhold arg '$arg' want X,Y,secs"}else{Mouse-Hold $hp[0].Trim() $hp[1].Trim() $hp[2].Trim()};Start-Sleep -Seconds 1}
'rhold'{$hp=$arg -split ',';if($hp.Count -ne 3){Write-Host "bad rhold arg '$arg' want X,Y,secs"}else{Mouse-Hold $hp[0].Trim() $hp[1].Trim() $hp[2].Trim() -Right};Start-Sleep -Seconds 1}
'ldrag'{$dp=$arg -split ',';if($dp.Count -ne 5){Write-Host "bad ldrag arg '$arg' want X1,Y1,X2,Y2,secs"}else{Mouse-LDrag $dp[0].Trim() $dp[1].Trim() $dp[2].Trim() $dp[3].Trim() $dp[4].Trim()};Start-Sleep -Seconds 1}
'waitpixel'{$wp=$arg -split ',';if($wp.Count -ne 7){Write-Host "bad waitpixel arg '$arg' want X,Y,R,G,B,tol,timeout"}else{Wait-Pixel $wp[0].Trim() $wp[1].Trim() $wp[2].Trim() $wp[3].Trim() $wp[4].Trim() $wp[5].Trim() $wp[6].Trim()}}
'shot'{Shot $arg.Trim()}
'front'{Focus-Game}
'blockcf'{$hosts="$env:WINDIR\System32\drivers\etc\hosts"; $names=@('ns','api','auth','rooms','match','econ','clubs','cards','www','fluxrec-api','ai','api-dev','img') | ForEach-Object { "$_.ripo-ripoteam.workers.dev" }; $lines=$names | ForEach-Object { "127.0.0.1 $_ #FLUX-LANE-B-DRILL" }; Add-Content -Path $hosts -Value $lines; ipconfig /flushdns | Out-Null; $ini=''; try{$ini=(Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain' | ForEach-Object {$_.Line}) -join ' '}catch{}; "$((Get-Date).ToUniversalTime().ToString('o')) blockcf hosts_added=$($lines.Count) game_alive=$([bool](GameProc)) ini=[$ini]" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host; Start-Sleep -Seconds 2}
'unblockcf'{$hosts="$env:WINDIR\System32\drivers\etc\hosts"; $keep=Get-Content $hosts | Where-Object { $_ -notmatch 'FLUX-LANE-B-DRILL' }; Set-Content -Path $hosts -Value $keep; ipconfig /flushdns | Out-Null; "$((Get-Date).ToUniversalTime().ToString('o')) unblockcf game_alive=$([bool](GameProc))" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host; Start-Sleep -Seconds 2}
'drillmark'{$ini=''; try{$ini=(Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain' | ForEach-Object {$_.Line}) -join ' '}catch{}; "$((Get-Date).ToUniversalTime().ToString('o')) drillmark $($arg.Trim()) game_alive=$([bool](GameProc)) ini=[$ini]" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host}
default{Write-Host "unknown verb: $verb (arg: $arg) -- NO-OP, check spelling";Drill-Log "unknown_verb $verb"}
}}
Write-Host "script done for pid $ProcId"

