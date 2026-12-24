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


# --- Install tutorial filming (2026-12-20, player 1 only, once) ---
# Real footage: Rec Center arrival, download page after noon unlock,
# Windows button click, SmartScreen, setup GUI progress, launcher library.
try {
  $marker = 'D:\tutorial-filmed.txt'
  if ($env:PLAYER -eq '1' -and -not (Test-Path $marker)) {
    Set-Content $marker '1'
    $rs = "$env:GITHUB_WORKSPACE\.github\duo-2026\runscript.ps1"
    New-Item -ItemType Directory "$env:OUT\tutorial","$env:OUT\video" -Force | Out-Null
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.Windows.Forms
    if (-not ('TU' -as [type])) {
      Add-Type @"
        using System; using System.Runtime.InteropServices;
        public class TU {
          [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        }
"@
    }
    function TShot($name) {
      $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($vs.X, $vs.Y, 0, 0, $bmp.Size)
      $bmp.Save("$env:OUT\tutorial\$name.png", [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose(); Write-Host "tutorial shot $name"
    }
    function TClick($x,$y) {
      [TU]::SetCursorPos([int]$x,[int]$y) | Out-Null; Start-Sleep -Milliseconds 400
      [TU]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 120
      [TU]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 600
    }
    Invoke-WebRequest https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip -OutFile D:\ffmpeg.zip
    Expand-Archive D:\ffmpeg.zip D:\ffmpeg -Force
    $ff = (Get-ChildItem D:\ffmpeg -Recurse -Filter ffmpeg.exe | Select-Object -First 1).FullName
    New-Item -ItemType File D:\ffmpeg-stdin.txt -Force | Out-Null
    $script:trec = $null
    function RecStart($name) {
      $script:trec = Start-Process $ff -ArgumentList "-y","-f","gdigrab","-framerate","20","-i","desktop","-c:v","libx264","-preset","ultrafast","-threads","2","-crf","26","-maxrate","2500k","-bufsize","5000k","-pix_fmt","yuv420p","-movflags","frag_keyframe+empty_moov+default_base_moof","$env:OUT\video\$name.mp4" -PassThru -RedirectStandardError "$env:OUT\logs\ffmpeg-$name.txt" -RedirectStandardInput D:\ffmpeg-stdin.txt
      Start-Sleep -Seconds 2; Write-Host "tutorial recording $name"
    }
    function RecStop {
      if ($script:trec -and -not $script:trec.HasExited) { Stop-Process -Id $script:trec.Id -Force -ErrorAction SilentlyContinue; $script:trec.WaitForExit(10000) | Out-Null }
      Start-Sleep -Seconds 1
    }
    # 1) Rec Center arrival + movement (game logged in by p1 script)
    $gamePid = [int](Get-Content D:\game.pid -ErrorAction SilentlyContinue)
    if ($gamePid -and (Get-Process -Id $gamePid -ErrorAction SilentlyContinue)) {
      RecStart 'seg-reccenter'
      & $rs -ProcId $gamePid -Script "front; tap:TAB; wait:6; shot:tut_rc_menu_closed; hold:W,8; look:300,0; hold:W,8; tap:SPACE; hold:W,6; shot:tut_rc_end"
      RecStop
      TShot 'tut-01-reccenter'
      Stop-Process -Id $gamePid -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 3
    }
    "stage rc done $(Get-Date -Format o)" | Add-Content "$env:OUT\tutorial\log.txt"
    # 2) Wait for noon unlock (12:00 Europe/Sarajevo = 11:00 UTC) + buffer
    $unlock = [DateTime]::new(2026,12,20,11,1,30,[DateTimeKind]::Utc)
    $now = [DateTime]::UtcNow
    if ($now -lt $unlock) { $w=[int]($unlock-$now).TotalSeconds; Write-Host "tutorial waiting ${w}s for unlock"; Start-Sleep -Seconds $w }
    # 3) Browser: download page + Windows button click (Selenium/Edge, visible)
    "stage browser $(Get-Date -Format o)" | Add-Content "$env:OUT\tutorial\log.txt"
    $pyExe = (Get-Command python -ErrorAction SilentlyContinue).Source
    if (-not $pyExe) { $pyExe = (Get-Command py -ErrorAction SilentlyContinue).Source }
    "python exe: $pyExe" | Add-Content "$env:OUT\tutorial\log.txt"
    if ($pyExe) { & $pyExe -m pip install --quiet selenium 2>&1 | Select-Object -Last 3 | Add-Content "$env:OUT\tutorial\log.txt" }
    $py = @'
import time, os, glob
from selenium import webdriver
from selenium.webdriver.edge.options import Options
from selenium.webdriver.common.by import By
opts = Options()
opts.add_argument("--window-size=1920,1080")
opts.add_argument("--window-position=0,0")
opts.add_experimental_option("prefs", {"download.default_directory": os.path.expandvars(r"%USERPROFILE%\Downloads"), "download.prompt_for_download": False, "safebrowsing.enabled": True})
driver = webdriver.Edge(options=opts)
try:
    driver.get("https://flux.sitey.my/download/")
    time.sleep(8)
    print("title:", driver.title); print("url:", driver.current_url)
    for y in (400, 900, 1400, 0):
        driver.execute_script(f"window.scrollTo({{top:{y},behavior:'smooth'}})"); time.sleep(3)
    candidates = []
    for el in driver.find_elements(By.CSS_SELECTOR, "a,button"):
        txt = (el.text or "").strip(); href = el.get_attribute("href") or ""
        if "windows" in txt.lower() or "FluxRec-Setup" in href or "itch" in txt.lower():
            candidates.append((txt[:80], href, el)); print("candidate:", repr(txt[:80]), href)
    target = None
    for txt, href, el in candidates:
        if "windows" in txt.lower() and "itch" not in txt.lower(): target = el; break
    if target is None:
        for txt, href, el in candidates:
            if "FluxRec-Setup" in href: target = el; break
    if target is None:
        print("NO WINDOWS BUTTON FOUND"); print(driver.find_element(By.TAG_NAME, "body").text[:3000]); time.sleep(5)
    else:
        driver.execute_script("arguments[0].scrollIntoView({block:'center'})", target); time.sleep(3)
        driver.execute_script("arguments[0].style.outline='6px solid #00c2ff'; arguments[0].style.outlineOffset='4px'", target); time.sleep(3)
        print("clicking:", repr((target.text or "")[:80]), target.get_attribute("href"))
        target.click()
        dl_dir = os.path.expandvars(r"%USERPROFILE%\Downloads")
        for i in range(30):
            time.sleep(2)
            files = glob.glob(os.path.join(dl_dir, "FluxRec-Setup*"))
            print("downloads:", [(os.path.basename(f), os.path.getsize(f)) for f in files])
            done = [f for f in files if f.endswith(".exe") and os.path.getsize(f) > 1000000]
            partial = [f for f in files if f.endswith(".crdownload")]
            if done and not partial: print("DOWNLOAD COMPLETE:", done[0]); break
        time.sleep(4)
finally:
    driver.quit()
'@
    Set-Content D:\browser_click.py $py -Encoding utf8
    RecStart 'seg-browser'
    & $pyExe D:\browser_click.py 2>&1 | Tee-Object "$env:OUT\tutorial\browser-click.txt" | Write-Host
    Start-Sleep -Seconds 5; TShot 'tut-02-browser-after-click'; RecStop

    # Fallback: if Selenium path produced no download, film Edge manually
    $dlCheck = Get-ChildItem "$env:USERPROFILE\Downloads\FluxRec-Setup*.exe" -ErrorAction SilentlyContinue
    if (-not $dlCheck) {
      "stage edge fallback $(Get-Date -Format o)" | Add-Content "$env:OUT\tutorial\log.txt"
      RecStart 'seg-browser-edge'
      Start-Process msedge.exe -ArgumentList "--window-size=1920,1080","--window-position=0,0","https://flux.sitey.my/download/"
      Start-Sleep -Seconds 12; TShot 'tut-02b-edge-download-page'
      [System.Windows.Forms.SendKeys]::SendWait("{PGDN}"); Start-Sleep -Seconds 4; TShot 'tut-02c-edge-scrolled'
      [System.Windows.Forms.SendKeys]::SendWait("{PGDN}"); Start-Sleep -Seconds 4
      [System.Windows.Forms.SendKeys]::SendWait("{HOME}"); Start-Sleep -Seconds 4; TShot 'tut-02d-edge-top'
      RecStop
    }
    # 4) SmartScreen + setup GUI from the browser-downloaded file
    $dl = Get-ChildItem "$env:USERPROFILE\Downloads\FluxRec-Setup*.exe" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($dl) {
      Write-Host "browser-downloaded setup: $($dl.FullName) $($dl.Length) bytes"
      RecStart 'seg-smartscreen-setup'
      Start-Process explorer.exe -ArgumentList "/select,`"$($dl.FullName)`""
      Start-Sleep -Seconds 6; TShot 'tut-03-downloads-folder'
      Start-Process $dl.FullName -ArgumentList "--dir",$env:GAME_DIR
      Start-Sleep -Seconds 12; TShot 'tut-04-smartscreen-or-setup'
      TClick 760 640; Start-Sleep -Seconds 4; TShot 'tut-05-after-more-info'
      TClick 1150 700; Start-Sleep -Seconds 10; TShot 'tut-06-after-run-anyway'
      Start-Sleep -Seconds 25; TShot 'tut-07-setup-progress'
      RecStop
      Get-Process FluxRec-Setup,RipoTeamLauncher -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 3
    } else { Write-Host "WARNING no browser-downloaded setup"; TShot 'tut-03-no-download' }
    # 5) Launcher library (Play button surface)
    $launcher = "$env:GAME_DIR\RipoTeamLauncher.exe"
    if (Test-Path $launcher) {
      RecStart 'seg-launcher'
      Start-Process $launcher -ArgumentList "--play","--dir",$env:GAME_DIR | Out-Null
      Start-Sleep -Seconds 20; TShot 'tut-08-launcher-library'; RecStop
      Get-Process RipoTeamLauncher,FluxRec-Setup -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    }
    # Downscale segments for branch publish (<38MB each)
    Get-ChildItem "$env:OUT\video\seg-*.mp4" | ForEach-Object {
      $dst = "$env:OUT\tutorial\$($_.BaseName).mp4"
      & $ff -y -i $_.FullName -vf "scale=1280:720" -c:v libx264 -preset veryfast -crf 27 -maxrate 1600k -bufsize 3200k -pix_fmt yuv420p -movflags +faststart $dst 2>&1 | Select-Object -Last 1 | Write-Host
      Write-Host "$($_.Name) $($_.Length) -> $((Get-Item $dst -ErrorAction SilentlyContinue).Length)"
    }
    "tutorial filmed run $env:GITHUB_RUN_ID $(Get-Date -Format o)" | Set-Content "$env:OUT\tutorial\RUN.txt"
  }
} catch { Write-Host "tutorial filming failed: $_"; "FAILED: $_`n$($_.ScriptStackTrace)" | Set-Content "$env:OUT\tutorial\error.txt" -ErrorAction SilentlyContinue }

# --- Winter logo bundle extraction (2026-12-24, player 1 only, once) ---
# Scan installed Addressables bundles for RecRoomLogo_WinterWonderland_Sprite,
# patch it with the Flux Rec icon, publish filename/md5/size + base64 gzip.
try {
  $wmarker = 'D:\winter-logo-done.txt'
  if ($env:PLAYER -eq '1' -and -not (Test-Path $wmarker)) {
    Set-Content $wmarker '1'
    $pyExe = (Get-Command python -ErrorAction SilentlyContinue).Source
    if (-not $pyExe) { $pyExe = (Get-Command py -ErrorAction SilentlyContinue).Source }
    & $pyExe -m pip install --quiet "UnityPy==1.25.4" etcpak pillow 2>&1 | Select-Object -Last 2 | Write-Host
    $wpy = @'
import base64, gzip, hashlib, os, pathlib, subprocess, sys
import UnityPy
UnityPy.config.FALLBACK_UNITY_VERSION = '6000.0.27f1'
aa = pathlib.Path(os.environ['GAME_DIR']) / 'RecRoom_Data' / 'StreamingAssets' / 'aa' / 'StandaloneWindows64'
found = []
for p in sorted(aa.glob('*.bundle')):
    try:
        env = UnityPy.load(str(p))
        for obj in env.objects:
            if obj.type.name == 'Texture2D' and obj.peek_name() == 'RecRoomLogo_WinterWonderland_Sprite':
                found.append(p)
    except Exception:
        pass
print('winter bundles:', found)
assert len(found) == 1, found
ws = pathlib.Path(os.environ['GITHUB_WORKSPACE'])
patched = pathlib.Path(r'D:\winter-patched.bundle.gz')
subprocess.run([sys.executable, str(ws/'game/installer/tools/apply_fluxrec_logo.py'),
                str(found[0]), str(ws/'game/installer/assets/fluxrec-icon.png'), str(patched)], check=True)
raw = gzip.decompress(patched.read_bytes())
out = pathlib.Path(os.environ['OUT'])
(out/'winter-logo.txt').write_text(f"file={found[0].name}\nmd5={hashlib.md5(raw).hexdigest()}\nsize={len(raw)}\n")
(out/'winter-logo.b64').write_text(base64.b64encode(patched.read_bytes()).decode())
print('winter done', found[0].name, len(raw))
'@
    Set-Content D:\winter_extract.py $wpy -Encoding utf8
    & $pyExe D:\winter_extract.py 2>&1 | Tee-Object "$env:OUT\winter-logo-log.txt" | Write-Host
  }
} catch { Write-Host "winter extraction failed: $_"; "FAILED: $_" | Set-Content "$env:OUT\winter-logo-error.txt" -ErrorAction SilentlyContinue }
