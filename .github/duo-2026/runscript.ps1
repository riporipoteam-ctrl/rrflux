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
#   retryclick:N poll 5s up to N for EITHER RETRY screen (v4: summer
#               light-blue OR orange 'Failed to download required
#               data', see retryclick-orange); click RETRY 960,865
#               only then, log which screen, else log not_found.
#   retryclick-orange:N poll 5s up to N for orange Failed-download
#               RETRY screen only (fail-bg corners 100,100 / 1820,100
#               / 100,980 / 1820,980 + button 800,865 + 1120,865;
#               v3 shots 32-35,37,38); click RETRY 960,865 only then.
#   waitwatch:N[,home] poll 2s up to N for watch OPEN (orange nav bar
#               170,1055 + 700,1055 + 1300,1055); ',home' also requires
#               Home selected pill 340,975 + 420,975 + cream 960,800.
#               Log waitwatch found/timeout; never clicks. Use before
#               nav clicks so a derailed outfit/chat state (v3 shots
#               10-17, watch closed) is logged, not clicked through.
#   waitprofile:N[,subscribe] poll 2s up to N for other-player profile
#               OPEN (header 1500,60 + red Profile pill 705,152 +
#               navy body 200,250 + 300,600 + footer 300,880 +
#               subscribe area 1545,880 footer-or-hover). ',subscribe'
#               also requires Subscribe-now label text pixels (2 of
#               1567,909 / 1506,909 / 1488,915 cream-white; n=1 clean
#               sample, screenshot still decides label). Log only.
#               Predicates validated on 81 shots: see PREDICATES.md
#               in lane-b-duo-v4-prepared (v4, 2026-12-25).
#   openwatch:N if watch already open log already_open (no TAB, so an
#               open watch is never toggled shut); else TAB ONCE + poll
#               2s, NEVER re-TAB (2026-12-29: re-TAB closed a watch that
#               had reopened to a nav-less modal); timeout is SOFT (speed
#               gate): shot gate_soft_watch, log, sequence CONTINUES.
#               Baseline run 52390265060 lost its set tail to the old
#               abort. gatewatch/gatepeople/gateprofile still abort
#               (drill write protection) - ctl sets must not use them.
#   back[:N]    click modal back arrow 185,65 (inside watch panel; proven 2026-12-29) N times (default 1),
#               4s settle each. Store/Customize/Profile/Search are
#               modals with NO bottom nav: always back + waitwatch +
#               clickifwatch home between pages, never blind nav click.
#   gatewatch:N / gatepeople:N / gateprofile:N
#               poll 2s (watch / watch+People red pill 950,150 /
#               profile predicates above); found logs gate<name>
#               found. TIMEOUT = shot gate_fail_<name>, log
#               gate_abort, END sequence (remaining actions skipped,
#               collect/out still run; hosts block removed first if
#               blocked). gateprofile sits BEFORE blockcf in p1, so a
#               derailed nav aborts before block/write, never clicks
#               blind in the dorm. Graceful flag+break, never throw.
#   clickifwatch:X,Y / clickifprofile:X,Y
#               click ONLY if watch/profile predicate holds right
#               now; else log clickif<name> skipped_not_open, no
#               click. Cursor parked 960,540 before the test.
#   statecheck:LABEL log+shot state_<LABEL>: watch_open/home/black/
#               summer_retry/orange_retry/account_card/search_ready.
#               Run before every stage (rerun2: no driver idle gaps).
#   recoverwatch:N state-aware soft recovery, max 3 attempts in N s:
#               retry screen -> RETRY click; account card -> PLAY+TOS;
#               watch open -> home; modal/watch-closed -> back then
#               TAB once only while watch predicate is false; black
#               -> wait+TAB once. Logs every attempt, never aborts.
#   waitshard:N,MODE poll MATCH_API shard for MY_ID/OTHER_ID every
#               10s up to N: mein|otherin|same|meout|otherout (i<N>
#               shard = in a room instance). Shot every 60s as
#               keepalive/evidence. Soft timeout, logs both shards.
#               In-script rendezvous: YAML shard poll cannot run
#               while a ctl set is executing.
#   opensearch:N poll for Play/Explore SEARCH ROOMS button (watch
#               open + orange header 700,62 + cream button 1380,40/
#               1600,85; validated vs Dec25 explore + gzip home/
#               people/play-blank/store shots), click 1492,62 ONLY
#               then + field 700,155. On Home 1492,62 is the
#               currency bar (gzip harness fail) - never click blind.
# Unknown verbs log unknown_verb to drill-log (phase0 semantics).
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
function Is-NavOrange($c) { return ($c.R -gt 230 -and $c.G -ge 85 -and $c.G -le 135 -and $c.B -ge 40 -and $c.B -le 70) }
function Is-SelectedPill($c) { return ($c.R -ge 180 -and $c.R -le 215 -and $c.G -ge 75 -and $c.G -le 110 -and $c.B -ge 40 -and $c.B -le 65) }
function Is-RedPill($c) { return ($c.R -ge 200 -and $c.R -le 235 -and $c.G -ge 45 -and $c.G -le 80 -and $c.B -ge 25 -and $c.B -le 55) }
function Is-NavyBody($c) { return ($c.R -lt 70 -and $c.G -lt 70 -and $c.B -ge 50 -and $c.B -le 90 -and $c.B -gt ($c.R + 10)) }
function Is-FooterOrange($c) { return ($c.R -gt 235 -and $c.G -ge 115 -and $c.G -le 140 -and $c.B -ge 65 -and $c.B -le 90) }
function Is-HoverPill($c) { return ($c.R -ge 205 -and $c.R -le 230 -and $c.G -ge 100 -and $c.G -le 120 -and $c.B -ge 60 -and $c.B -le 80) }
function Is-FailBg($c) { return ($c.R -ge 225 -and $c.R -le 245 -and $c.G -ge 150 -and $c.G -le 185 -and $c.B -ge 60 -and $c.B -le 135) }
function Is-Cream($c) { return ($c.R -gt 230 -and $c.G -gt 220 -and $c.B -gt 200) }
function Is-CreamText($c) { return ($c.R -gt 235 -and $c.G -gt 215 -and $c.B -gt 195) }
function Test-WatchOpen { return ((Is-NavOrange (Client-Pixel 170 1055)) -and (Is-NavOrange (Client-Pixel 700 1055)) -and (Is-NavOrange (Client-Pixel 1300 1055))) }
function Test-WatchHome { return ((Test-WatchOpen) -and (Is-SelectedPill (Client-Pixel 340 975)) -and (Is-SelectedPill (Client-Pixel 420 975)) -and (Is-Cream (Client-Pixel 960 800))) }
function Test-ProfileOpen { $sub=Client-Pixel 1545 880; return ((Is-HeaderOrange (Client-Pixel 1500 60)) -and (Is-RedPill (Client-Pixel 705 152)) -and (Is-NavyBody (Client-Pixel 200 250)) -and (Is-NavyBody (Client-Pixel 300 600)) -and (Is-FooterOrange (Client-Pixel 300 880)) -and ((Is-FooterOrange $sub) -or (Is-HoverPill $sub))) }
function Test-ProfileSubscribe { if(-not (Test-ProfileOpen)){ return $false }; $n=0; foreach($pt in @(@(1567,909),@(1506,909),@(1488,915))){ if(Is-CreamText (Client-Pixel $pt[0] $pt[1])){ $n++ } }; return ($n -ge 2) }
function Test-OrangeRetry { return ((Is-FailBg (Client-Pixel 100 100)) -and (Is-FailBg (Client-Pixel 1820 100)) -and (Is-FailBg (Client-Pixel 100 980)) -and (Is-FailBg (Client-Pixel 1820 980)) -and (Is-OrangeBtn (Client-Pixel 800 865)) -and (Is-OrangeBtn (Client-Pixel 1120 865))) }
function Test-SummerRetry { return ((Is-RetryBlue (Client-Pixel 200 200)) -and (Is-RetryBlue (Client-Pixel 1820 980)) -and (Is-OrangeBtn (Client-Pixel 800 865)) -and (Is-OrangeBtn (Client-Pixel 1120 865))) }
function Park-Cursor { $o=Client-Origin; [System.Windows.Forms.Cursor]::Position=New-Object System.Drawing.Point(($o.X+960),($o.Y+540)) }
function Wait-Watch($arg) { $p=$arg -split ','; $timeout=[int]$p[0]; $isHome=($p.Count -gt 1 -and $p[1].Trim() -eq 'home'); Focus-Game; Park-Cursor; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt $timeout){ $ok=if($isHome){ Test-WatchHome }else{ Test-WatchOpen }; if($ok){ Drill-Log "waitwatch found home=$isHome elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; Start-Sleep -Seconds 2 }; Drill-Log "waitwatch timeout_s=$timeout home=$isHome watch_not_open_no_click" }
function Wait-Profile($arg) { $p=$arg -split ','; $timeout=[int]$p[0]; $sub=($p.Count -gt 1 -and $p[1].Trim() -eq 'subscribe'); Focus-Game; Park-Cursor; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt $timeout){ $ok=if($sub){ Test-ProfileSubscribe }else{ Test-ProfileOpen }; if($ok){ Drill-Log "waitprofile found subscribe=$sub elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; Start-Sleep -Seconds 2 }; Drill-Log "waitprofile timeout_s=$timeout subscribe=$sub profile_not_open_no_click" }
function Retry-Click-Orange($timeout) { Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt [int]$timeout){ if(Test-OrangeRetry){ Drill-Log "retryclick-orange found elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_retry_960_865"; $o=Client-Origin; Mouse-Click ($o.X+960) ($o.Y+865); Start-Sleep -Seconds 2; return }; Start-Sleep -Seconds 5 }; Drill-Log "retryclick-orange not_found_timeout_s=$timeout no_click" }
function Retry-Click-Either($timeout) { Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($sw.Elapsed.TotalSeconds -lt [int]$timeout){ $kind=''; if(Test-OrangeRetry){ $kind='orange' }elseif(Test-SummerRetry){ $kind='summer' }; if($kind){ Drill-Log "retryclick $(if($kind -eq 'orange'){'found_orange'}else{'found_summer'}) elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_retry_960_865"; $o=Client-Origin; Mouse-Click ($o.X+960) ($o.Y+865); Start-Sleep -Seconds 2; return }; Start-Sleep -Seconds 5 }; Drill-Log "retryclick not_found_timeout_s=$timeout no_click" }
function Test-PeopleOpen { return ((Test-WatchOpen) -and (Is-RedPill (Client-Pixel 950 150))) }
function Is-TileBg($c) { return ($c.R -ge 225 -and $c.R -le 238 -and $c.G -ge 212 -and $c.G -le 226 -and $c.B -ge 195 -and $c.B -le 210) }
function Test-TileLoaded { return ((Test-PeopleOpen) -and (Is-TileBg (Client-Pixel 600 365)) -and (Is-TileBg (Client-Pixel 620 400)) -and (Is-Cream (Client-Pixel 470 480))) }
function Open-TileProfile($arg) { $p=$arg -split ','; $timeout=[int]$p[0]; $soft=($p.Count -gt 1 -and $p[1].Trim() -eq 'soft'); Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); $attempts=0; while($true){ Park-Cursor; if(Test-ProfileOpen){ Drill-Log "opentileprofile found attempts=$attempts elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; if($sw.Elapsed.TotalSeconds -ge $timeout){ Drill-Log "opentileprofile timeout_s=$timeout attempts=$attempts soft=$soft"; if(-not $soft){ Abort-Sequence 'profile' }; return }; if(Test-TileLoaded){ $attempts++; Drill-Log "opentileprofile tile_loaded attempt=$attempts clicking_420_365"; $o=Client-Origin; Mouse-Click ($o.X+420) ($o.Y+365); Start-Sleep -Seconds 6 } else { Start-Sleep -Seconds 2 } } }
function Is-BlackPixel($c) { return ($c.R -lt 20 -and $c.G -lt 20 -and $c.B -lt 20) }
function Test-BlackScreen { return ((Is-BlackPixel (Client-Pixel 200 200)) -and (Is-BlackPixel (Client-Pixel 960 540)) -and (Is-BlackPixel (Client-Pixel 1700 800))) }
function Test-AccountCard { return ((Is-OrangeBtn (Client-Pixel 1308 621)) -and (Is-Cream (Client-Pixel 960 540)) -and (-not (Test-WatchOpen))) }
function Test-SearchRoomsReady { return ((Test-WatchOpen) -and (Is-HeaderOrange (Client-Pixel 700 62)) -and (Is-CreamText (Client-Pixel 1380 40)) -and (Is-CreamText (Client-Pixel 1600 85))) }
function State-Check($label) { Focus-Game; Park-Cursor; $wo=Test-WatchOpen; $wh=if($wo){Test-WatchHome}else{$false}; Drill-Log "statecheck label=$label watch_open=$wo watch_home=$wh black=$(Test-BlackScreen) summer_retry=$(Test-SummerRetry) orange_retry=$(Test-OrangeRetry) account_card=$(Test-AccountCard) search_ready=$(Test-SearchRoomsReady)"; Shot "state_$label" }
function Recover-Watch($timeout) { Focus-Game; Park-Cursor; $sw=[System.Diagnostics.Stopwatch]::StartNew(); for($attempt=1; $attempt -le 3; $attempt++){ if($sw.Elapsed.TotalSeconds -ge [double]$timeout){ Drill-Log "recoverwatch timeout_s=$timeout attempt=$attempt soft_continue"; return }; if(Test-WatchOpen){ Drill-Log "recoverwatch attempt=$attempt watch_open_clicking_home"; $o=Client-Origin; Mouse-Click ($o.X+381) ($o.Y+1000); Start-Sleep -Seconds 6; Drill-Log "recoverwatch recovered_home attempt=$attempt elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; if((Test-SummerRetry) -or (Test-OrangeRetry)){ Drill-Log "recoverwatch attempt=$attempt retry_screen_clicking_retry"; $o=Client-Origin; Mouse-Click ($o.X+960) ($o.Y+865); Start-Sleep -Seconds 15; continue }; if(Test-AccountCard){ Drill-Log "recoverwatch attempt=$attempt account_card_clicking_play"; $o=Client-Origin; Mouse-Click ($o.X+1308) ($o.Y+621); Start-Sleep -Seconds 18; Mouse-Click ($o.X+1360) ($o.Y+748); Start-Sleep -Seconds 8; Mouse-Click ($o.X+1360) ($o.Y+748); Start-Sleep -Seconds 20; continue }; if(Test-BlackScreen){ Drill-Log "recoverwatch attempt=$attempt black_screen_wait_tab_once"; Start-Sleep -Seconds 10; Hold-Key 'TAB' 0.15; Start-Sleep -Seconds 8; continue }; Drill-Log "recoverwatch attempt=$attempt watch_closed_back_then_tab_once"; $o=Client-Origin; Mouse-Click ($o.X+185) ($o.Y+65); Start-Sleep -Seconds 4; if(Test-WatchOpen){ continue }; Hold-Key 'TAB' 0.15; Start-Sleep -Seconds 8 }; Drill-Log "recoverwatch unrecovered_after_3_attempts soft_continue elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; Shot 'recoverwatch_unrecovered' }
$script:ShardCmoFallbackLogged=$false
function Get-Shard($id) { try { $r=Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$id" -TimeoutSec 15; return [string]$r.shard } catch { try { $r=Invoke-RestMethod "https://vm-server.madebycmo.com/tachyon/shard?id=$id" -TimeoutSec 15; if(-not $script:ShardCmoFallbackLogged){ $script:ShardCmoFallbackLogged=$true; Drill-Log "waitshard match_api_cf_failed_using_cmo_shard_fallback" }; return [string]$r.shard } catch { return "ERR" } } }
function Wait-Shard($arg) { $p=$arg -split ','; $timeout=[int]$p[0]; $mode=$p[1].Trim(); if(-not $env:MATCH_API -or -not $env:MY_ID -or -not $env:OTHER_ID){ Drill-Log "waitshard mode=$mode unavailable_env soft_continue"; return }; Focus-Game; $sw=[System.Diagnostics.Stopwatch]::StartNew(); $last=''; $nextShot=60; while($true){ $mine=Get-Shard $env:MY_ID; $other=Get-Shard $env:OTHER_ID; $pair="me=$mine other=$other"; if($pair -ne $last){ Drill-Log "waitshard mode=$mode $pair elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; $last=$pair }; $ok=$false; if($mode -eq 'mein'){ $ok=($mine -like 'i*') } elseif($mode -eq 'otherin'){ $ok=($other -like 'i*') } elseif($mode -eq 'same'){ $ok=(($mine -like 'i*') -and ($mine -eq $other)) } elseif($mode -eq 'meout'){ $ok=(($mine -ne 'ERR') -and ($mine -notlike 'i*')) } elseif($mode -eq 'otherout'){ $ok=(($other -ne 'ERR') -and ($other -notlike 'i*')) }; if($ok){ Drill-Log "waitshard found mode=$mode $pair elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; if($sw.Elapsed.TotalSeconds -ge $timeout){ Drill-Log "waitshard timeout mode=$mode $pair timeout_s=$timeout soft_continue"; Shot "waitshard_${mode}_timeout"; return }; if($sw.Elapsed.TotalSeconds -ge $nextShot){ Shot "waitshard_${mode}_$([int]$sw.Elapsed.TotalSeconds)s"; $nextShot+=60 }; Focus-Game; Park-Cursor; Start-Sleep -Seconds 10 } }
function Open-Search($timeout) { Focus-Game; Park-Cursor; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($true){ if(Test-SearchRoomsReady){ Drill-Log "opensearch found elapsed_s=$([int]$sw.Elapsed.TotalSeconds) clicking_search_rooms_1492_62"; $o=Client-Origin; Mouse-Click ($o.X+1492) ($o.Y+62); Start-Sleep -Seconds 5; Mouse-Click ($o.X+700) ($o.Y+155); Start-Sleep -Seconds 2; Drill-Log "opensearch field_clicked_700_155"; return }; if($sw.Elapsed.TotalSeconds -ge [double]$timeout){ Drill-Log "opensearch timeout_s=$timeout search_button_not_ready_no_click"; Shot 'opensearch_timeout'; return }; Start-Sleep -Seconds 2 } }
function Abort-Sequence($name) { Shot "gate_fail_$name"; if($script:CfBlocked){ $hosts="$env:WINDIR\System32\drivers\etc\hosts"; $keep=Get-Content $hosts | Where-Object { $_ -notmatch 'FLUX-LANE-B-DRILL' }; Set-Content -Path $hosts -Value $keep; ipconfig /flushdns | Out-Null; $script:CfBlocked=$false; Drill-Log "gate_abort_cleanup unblockcf_hosts_removed" }; $script:Aborted=$true; Drill-Log "gate_abort $name sequence_ended_remaining_actions_skipped" }
function Gate-Poll($name,[scriptblock]$test,$timeout) { Focus-Game; Park-Cursor; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($true){ if(& $test){ Drill-Log "gate$name found elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; if($sw.Elapsed.TotalSeconds -ge [double]$timeout){ Drill-Log "gate$name timeout_s=$timeout no_click"; Abort-Sequence $name; return }; Start-Sleep -Seconds 2 } }
function Open-Watch($timeout) { Focus-Game; Park-Cursor; if(Test-WatchOpen){ Drill-Log "openwatch already_open"; return }; Hold-Key 'TAB' 0.15; $sw=[System.Diagnostics.Stopwatch]::StartNew(); while($true){ if(Test-WatchOpen){ Drill-Log "openwatch found elapsed_s=$([int]$sw.Elapsed.TotalSeconds)"; return }; if($sw.Elapsed.TotalSeconds -ge [double]$timeout){ Drill-Log "openwatch timeout_soft_s=$timeout no_abort_sequence_continues"; Shot 'gate_soft_watch'; return }; Start-Sleep -Seconds 2 } }
function Click-If($name,[scriptblock]$test,$x,$y) { Focus-Game; Park-Cursor; if(& $test){ Drill-Log "clickif$name fired x=$x y=$y"; $o=Client-Origin; Mouse-Click ($o.X+[int]$x) ($o.Y+[int]$y) } else { Drill-Log "clickif$name skipped_not_open x=$x y=$y no_click" }; Start-Sleep -Seconds 2 }
$script:Aborted=$false; $script:CfBlocked=$false
# --- Patch-2026 injection hooks (2026-12-29, see patch-inject.ps1 header) ---
# Validate step (pre-install, ProcId 0, ocr_preflight): spawn the patch-2026
# source build detached so it overlaps install + first launch. Never
# break validation if the spawn itself fails; Swap retries synchronously.
if ($ProcId -eq 0 -and $Script -match 'ocr_preflight') {
  try {
    $inject = Join-Path $PSScriptRoot 'patch-inject.ps1'
    $shellExe = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
    if (-not $shellExe) { $shellExe = (Get-Command powershell.exe -ErrorAction SilentlyContinue).Source }
    Start-Process $shellExe -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',$inject,'-Phase','Build' | Out-Null
    Write-Host 'patch: background build spawned'
  } catch { Write-Host "patch: background build spawn failed (Swap will retry): $_" }
}
# Login step (p<N>.txt drillmark speedgate_p<N>_login_start): swap the
# v96 DLL for the patch build and relaunch directly BEFORE any login
# action, then drive the new pid. Fail-closed: patch-inject.ps1 kills
# the game and throws on failure, so this login step fails instead of
# testing the old client under a patch label.
if ($Script -match 'speedgate_p[12]_login_start') {
  $inject = Join-Path $PSScriptRoot 'patch-inject.ps1'
  Drill-Log "patch_swap_start old_pid=$ProcId"
  $swapOut = & $inject -Phase Swap
  $swapOut | Write-Host
  $pidLine = $swapOut | Where-Object { $_ -match '^PATCH_NEW_PID=(\d+)$' } | Select-Object -Last 1
  if (-not $pidLine) { throw 'patch swap did not report a new game pid' }
  $ProcId = [int]($pidLine -replace '^PATCH_NEW_PID=','')
  Drill-Log "patch_swap_done new_pid=$ProcId login_proceeds_on_patch"
}
foreach($action in ($Script -split "[;`n]")){ if($script:Aborted){ Write-Host "sequence aborted by gate; skipping remaining actions"; break }; $action=$action.Trim();if(-not $action -or $action.StartsWith('#')){continue};$parts=$action -split ':',2;$verb=$parts[0].Trim();$arg=if($parts.Count -gt 1){$parts[1]}else{''};$arg=$arg.Replace('{USER}',[string]$env:DUO_USER).Replace('{PASS}',[string]$env:DUO_PASS);if ($verb -eq 'type' -or $verb -eq 'key') { Write-Host ">> $verb : [redacted]"; Drill-Log "action $verb [redacted]" } else { Write-Host ">> $verb : $arg"; Drill-Log "action $verb $arg" };switch($verb){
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
'retryclick'{Retry-Click-Either $arg}
'retryclick-orange'{Retry-Click-Orange $arg}
'waitwatch'{Wait-Watch $arg}
'waitprofile'{Wait-Profile $arg}
'openwatch'{Open-Watch $arg}
'gatewatch'{Gate-Poll 'watch' {Test-WatchOpen} $arg}
'gatepeople'{Gate-Poll 'people' {Test-PeopleOpen} $arg}
'gateprofile'{Gate-Poll 'profile' {Test-ProfileOpen} $arg}
'opentileprofile'{Open-TileProfile $arg}
'clickifwatch'{$xy=$arg -split ',';Click-If 'watch' {Test-WatchOpen} $xy[0].Trim() $xy[1].Trim()}
'clickifprofile'{$xy=$arg -split ',';Click-If 'profile' {Test-ProfileOpen} $xy[0].Trim() $xy[1].Trim()}
'statecheck'{State-Check $arg.Trim()}
'recoverwatch'{Recover-Watch $arg}
'waitshard'{Wait-Shard $arg}
'opensearch'{Open-Search $arg}
'back'{$bn=1; if($arg.Trim()){$bn=[int]$arg.Trim()}; for($bi=0;$bi -lt $bn;$bi++){ $o=Client-Origin; Mouse-Click ($o.X+185) ($o.Y+65); Start-Sleep -Seconds 4 }; Drill-Log "back clicks=$bn at_185_65"}
'shot'{Shot $arg.Trim()}
'front'{Focus-Game}
'blockcf'{$hosts="$env:WINDIR\System32\drivers\etc\hosts"; $names=@('ns','api','auth','rooms','match','econ','clubs','cards','www','fluxrec-api','ai','api-dev','img') | ForEach-Object { "$_.ripo-ripoteam.workers.dev" }; $lines=$names | ForEach-Object { "127.0.0.1 $_ #FLUX-LANE-B-DRILL" }; Add-Content -Path $hosts -Value $lines; ipconfig /flushdns | Out-Null; $ini=''; try{$ini=(Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain' | ForEach-Object {$_.Line}) -join ' '}catch{}; "$((Get-Date).ToUniversalTime().ToString('o')) blockcf hosts_added=$($lines.Count) game_alive=$([bool](GameProc)) ini=[$ini]" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host; Start-Sleep -Seconds 2; $script:CfBlocked=$true}
'unblockcf'{$hosts="$env:WINDIR\System32\drivers\etc\hosts"; $keep=Get-Content $hosts | Where-Object { $_ -notmatch 'FLUX-LANE-B-DRILL' }; Set-Content -Path $hosts -Value $keep; ipconfig /flushdns | Out-Null; "$((Get-Date).ToUniversalTime().ToString('o')) unblockcf game_alive=$([bool](GameProc))" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host; Start-Sleep -Seconds 2; $script:CfBlocked=$false}
'drillmark'{$ini=''; try{$ini=(Select-String -Path "$env:GAME_DIR\2026patch.ini" -Pattern 'ApiHost|ServerDomain' | ForEach-Object {$_.Line}) -join ' '}catch{}; "$((Get-Date).ToUniversalTime().ToString('o')) drillmark $($arg.Trim()) game_alive=$([bool](GameProc)) ini=[$ini]" | Tee-Object -FilePath "$env:OUT\drill-log.txt" -Append | Write-Host}
default{Write-Host "unknown verb: $verb (arg: $arg) -- NO-OP, check spelling";Drill-Log "unknown_verb $verb"}
}}
Write-Host "script done for pid $ProcId"

