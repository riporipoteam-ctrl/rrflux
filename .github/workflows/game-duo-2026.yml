name: Game duo test 2026 (two players, same public session)

# Two March-2026 clients, each on its own windows-2022 runner (matrix), both
# installed and launched through the real Ripo Team launcher release
# (FluxRec-Setup.exe --silent install, then RipoTeamLauncher.exe --launch-game,
# exactly what players run: 2026patch + Steam/Referee bypass + auto-update).
# Each job logs its test account in with a UI script, then polls the live
# match API  GET /tachyon/shard?id=<accountId>  for BOTH accounts. The API
# is the rendezvous: the jobs run concurrently and the poll shows whether
# both players resolve to the same i<N> shard (same roomInstanceId).
#
# UI scripts live in .github/duo-2026/*.txt so iterating on click
# coordinates is a commit to the ci/duo-2026 branch (push triggers this
# workflow there; workflow_dispatch works once the file is on main).
on:
  push:
    branches: [ci/duo-2026, feat/rec-center-duo-relay-fallback]
    paths:
      - '.github/workflows/game-duo-2026.yml'
      - '.github/duo-2026/**'
  workflow_dispatch:
    inputs:
      launcher_tag:
        description: 'Ripo Team launcher release tag (FluxRec-Setup.exe)'
        required: true
        default: 'ripo-team-launcher-v1.1.27'
      theme_p1:
        description: "Theme for player 1 (Default, Light, Dark, Flux Rec, Animated, Purple, Green, Pink)"
        required: false
        default: "Flux Rec"
      theme_p2:
        description: "Theme for player 2"
        required: false
        default: "Dark"
      ctl_minutes:
        description: 'Minutes the remote-control loop stays open (default 60)'
        required: false
        default: ''

concurrency:
  group: game-duo-2026
  cancel-in-progress: true

permissions:
  contents: write
  actions: read

jobs:
  # Fetch the exact client archive the launcher installs (same URL and size
  # the launcher pins: CLIENT_ZIP_MIRRORS / CLIENT_ZIP_SIZE in
  # game/installer/src/main.rs) ONCE into the Actions cache, so the two
  # player jobs don't each hit the rate-limited third-party archive with
  # 8-way range requests. The installer finds it in its own download cache
  # path, re-verifies the size and installs normally from it.
  fetch-client:
    runs-on: windows-2022
    timeout-minutes: 40
    steps:
      - name: Check cache
        id: c
        uses: actions/cache/restore@v4
        with:
          path: C:\zipcache
          key: client-zip-20260323.14
          lookup-only: true
      - name: Download client archive (single stream, resumable)
        if: steps.c.outputs.cache-hit != 'true'
        shell: pwsh
        run: |
          New-Item -ItemType Directory C:\zipcache -Force | Out-Null
          $out = 'C:\zipcache\client-20260323.14.zip'
          $url = 'https://archive.recagain.site/download/manifest/8867414017562658247'
          for ($i = 1; $i -le 4; $i++) {
            & curl.exe -sS -L --retry 3 --retry-delay 20 -C - -o $out $url
            $len = (Get-Item $out -ErrorAction SilentlyContinue).Length
            Write-Host "attempt ${i}: $len bytes"
            if ($len -eq 4543084133) { break }
            Start-Sleep -Seconds 30
          }
          if ((Get-Item $out).Length -ne 4543084133) { throw "client archive size mismatch" }
      - name: Save cache
        if: steps.c.outputs.cache-hit != 'true'
        uses: actions/cache/save@v4
        with:
          path: C:\zipcache
          key: client-zip-20260323.14

  player:
    needs: fetch-client
    runs-on: windows-2022
    timeout-minutes: 160
    strategy:
      fail-fast: false
      matrix:
        include:
          - player: 1
            username: FluxTester42
            account_id: 21
            other_id: 24
          - player: 2
            username: FluxTester44
            account_id: 24
            other_id: 21
    env:
      LAUNCHER_TAG: ${{ inputs.launcher_tag || 'ripo-team-launcher-v1.1.27' }}
      DUO_PASS: ${{ secrets.DUO_PASSWORD }}
      DUO_USER: ${{ matrix.username }}
      MY_ID: ${{ matrix.account_id }}
      OTHER_ID: ${{ matrix.other_id }}
      PLAYER: ${{ matrix.player }}
      MATCH_API: https://match.ripo-ripoteam.workers.dev
      GAME_DIR: D:\FluxRec
      OUT: D:\out
    steps:
      - uses: actions/checkout@v4

      - name: Prep
        shell: pwsh
        run: |
          if (-not $env:DUO_PASS) { throw 'Set repository secret DUO_PASSWORD for both test accounts before running this workflow.' }
          Write-Host "::add-mask::$env:DUO_PASS"
          New-Item -ItemType Directory "$env:OUT\shots" -Force | Out-Null
          New-Item -ItemType Directory "$env:OUT\logs" -Force | Out-Null
          # The launcher's one-time "link your Flux account?" message box would
          # block --launch-game on a headless runner: pre-answer it.
          $fr = Join-Path $env:LOCALAPPDATA 'FluxRec'
          New-Item -ItemType Directory $fr -Force | Out-Null
          Set-Content -Path (Join-Path $fr 'flux_link.txt') -Value 'dismissed' -NoNewline
          # Try to raise the runner's 1024x768 virtual display so the 1280x720
          # game window fits on screen (fail-soft).
          Add-Type @"
            using System; using System.Runtime.InteropServices;
            public class DSP {
              [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]
              public struct DEVMODE {
                [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string dmDeviceName;
                public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra; public int dmFields;
                public int dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
                public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
                [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string dmFormName;
                public short dmLogPixels; public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
                public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
              }
              [DllImport("user32.dll")] public static extern bool EnumDisplaySettings(string d, int m, ref DEVMODE dm);
              [DllImport("user32.dll")] public static extern int ChangeDisplaySettings(ref DEVMODE dm, int f);
            }
          "@
          try {
            $dm = New-Object DSP+DEVMODE; $dm.dmSize = [System.Runtime.InteropServices.Marshal]::SizeOf($dm)
            [DSP]::EnumDisplaySettings($null, -1, [ref]$dm) | Out-Null
            $dm.dmPelsWidth = 1920; $dm.dmPelsHeight = 1080; $dm.dmFields = 0x80000 -bor 0x100000
            Write-Host "ChangeDisplaySettings -> $([DSP]::ChangeDisplaySettings([ref]$dm, 0))"
          } catch { Write-Host "resolution change failed: $_" }
          Add-Type -AssemblyName System.Windows.Forms
          Write-Host "screen:" ([System.Windows.Forms.SystemInformation]::VirtualScreen)
          Write-Host "RAM GB:" ([math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB,1))
          # Only allow loop duration from config; never override GAME_DIR or dispatch tag.
          foreach ($line in (Get-Content .github\duo-2026\config.env)) {
            if ($line -match '^CTL_MINUTES=(\d+)$') { "CTL_MINUTES=$($matches[1])" | Out-File $env:GITHUB_ENV -Append }
          }
          if ("${{ inputs.ctl_minutes }}") { "CTL_MINUTES=${{ inputs.ctl_minutes }}" | Out-File $env:GITHUB_ENV -Append }
          try { Write-Host "relay status: $((Invoke-RestMethod "$env:MATCH_API/relay/tachyon" -TimeoutSec 20) | ConvertTo-Json -Compress)" } catch { Write-Host "relay status failed: $_" }
          # Baseline shard for both accounts before anything boots.
          foreach ($id in @($env:MY_ID, $env:OTHER_ID)) {
            try { $r = Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$id" -TimeoutSec 20; Write-Host "baseline shard $id -> $($r | ConvertTo-Json -Compress)" } catch { Write-Host "baseline shard $id failed: $_" }
          }

      - name: Download launcher release
        shell: pwsh
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          if ($env:LAUNCHER_TAG -like 'run:*') {
            # Test build straight from a Build Ripo Team Launcher run artifact (no release needed).
            $rid = $env:LAUNCHER_TAG.Substring(4)
            gh run download $rid -R riporipoteam-ctrl/rrflux -n Ripo-Team-Launcher-Setup -D D:\la
            Copy-Item (Get-ChildItem D:\la -Recurse -Filter FluxRec-Setup.exe | Select-Object -First 1).FullName D:\FluxRec-Setup.exe
            "FluxRec-Setup.exe $((Get-FileHash D:\FluxRec-Setup.exe -Algorithm SHA256).Hash.ToLower())" | Out-File D:\SHA256SUMS.txt -Encoding ascii
          } else {
          $base = "https://github.com/riporipoteam-ctrl/rrflux/releases/download/$env:LAUNCHER_TAG"
          Invoke-WebRequest "$base/FluxRec-Setup.exe" -OutFile D:\FluxRec-Setup.exe
          Invoke-WebRequest "$base/SHA256SUMS.txt" -OutFile D:\SHA256SUMS.txt
          }
          $want = ([regex]::Match((Get-Content D:\SHA256SUMS.txt -Raw), '[0-9a-fA-F]{64}')).Value.ToLower()
          $got = (Get-FileHash D:\FluxRec-Setup.exe -Algorithm SHA256).Hash.ToLower()
          Write-Host "sha256 want=$want got=$got"
          if (-not $want -or $want -ne $got) { throw "FluxRec-Setup.exe hash mismatch" }
          if ($env:LAUNCHER_TAG -eq 'ripo-team-launcher-v1.1.27' -and
              ($got -ne 'b82fab22d5a1e02d0ce4ae247386f46e40a084fda454d4347f675560f9f9fc5a' -or
               (Get-Item D:\FluxRec-Setup.exe).Length -ne 23143936)) { throw 'v1.1.27 release differs from verified rollback' }

      # The 4.5 GB client archive from the HF mirror is the slow part. Cache the
      # exact archive the installer downloads (same path, same verification:
      # the installer re-checks size before using it, so a bad cache just
      # re-downloads).
      - name: Restore client archive cache
        id: zipcache
        uses: actions/cache/restore@v4
        with:
          path: C:\zipcache
          key: client-zip-20260323.14

      - name: Seed installer download cache
        shell: pwsh
        run: |
          if ('${{ steps.zipcache.outputs.cache-hit }}' -ne 'true') { Write-Host "::warning::client archive cache miss - installer will download it itself"; exit 0 }
          $d = Join-Path $env:LOCALAPPDATA 'FluxRec\downloads'
          New-Item -ItemType Directory $d -Force | Out-Null
          Move-Item C:\zipcache\client-20260323.14.zip (Join-Path $d 'client-20260323.14.zip') -Force
          Get-ChildItem $d | Format-Table Name, Length | Out-String | Write-Host

      - name: Install via launcher (silent, real install path)
        shell: pwsh
        timeout-minutes: 33
        run: |
          $sw = [Diagnostics.Stopwatch]::StartNew()
          $p = Start-Process D:\FluxRec-Setup.exe -ArgumentList "--dir","$env:GAME_DIR","--silent" -PassThru `
                 -RedirectStandardOutput "$env:OUT\logs\setup.stdout.txt" -RedirectStandardError "$env:OUT\logs\setup.stderr.txt"
          $deadline = (Get-Date).AddMinutes(30)
          while ((Get-Date) -lt $deadline -and -not $p.HasExited) {
            Start-Sleep -Seconds 30
            $sz = (Get-ChildItem $env:GAME_DIR -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
            Write-Host ("[{0:mm\:ss}] installing... game dir {1:N0} MB" -f $sw.Elapsed, ($sz/1MB))
          }
          if (-not $p.HasExited) { & "$env:GITHUB_WORKSPACE\.github\duo-2026\runscript.ps1" -ProcId 0 -Script "shot:install_timeout"; $p.Kill(); throw "install timed out" }
          Write-Host "installer exit code: $($p.ExitCode) after $($sw.Elapsed)"
          Get-Content "$env:OUT\logs\setup.stdout.txt" -Tail 40 -ErrorAction SilentlyContinue
          Get-Content "$env:OUT\logs\setup.stderr.txt" -Tail 40 -ErrorAction SilentlyContinue
          if ($p.ExitCode -ne 0) { throw "installer failed" }

      - name: Verify launcher install (game installs on first launch)
        shell: pwsh
        run: |
          $launcher = Join-Path $env:GAME_DIR 'RipoTeamLauncher.exe'
          if (-not (Test-Path $launcher)) { throw "Silent setup did not install $launcher" }
          if ((Get-FileHash $launcher).Hash -ne (Get-FileHash D:\FluxRec-Setup.exe).Hash) { throw 'Installed launcher differs from release' }
          Get-ChildItem $env:GAME_DIR | Select-Object Name, Length | Format-Table | Out-String | Write-Host

      - name: Seed Flux theme (inputs theme_p1 / theme_p2)
        shell: pwsh
        run: |
          $d = Join-Path $env:LOCALAPPDATA 'FluxRec'; New-Item -ItemType Directory $d -Force | Out-Null
          $t = if ('${{ matrix.player }}' -eq '1') { '${{ inputs.theme_p1 || 'Flux Rec' }}' } else { '${{ inputs.theme_p2 || 'Dark' }}' }
          Set-Content -NoNewline -Path (Join-Path $d 'theme.txt') -Value $t
          Write-Host "theme seeded: $t"
      - name: Launch via RipoTeamLauncher --launch-game
        timeout-minutes: 55
        shell: pwsh
        run: |
          $launcher = Join-Path $env:GAME_DIR 'RipoTeamLauncher.exe'
          Write-Host "launching: $launcher --launch-game"
          $l = Start-Process $launcher -ArgumentList "--launch-game","--dir","$env:GAME_DIR" -PassThru `
                 -RedirectStandardOutput "$env:OUT\logs\launcher.stdout.txt" -RedirectStandardError "$env:OUT\logs\launcher.stderr.txt"
          $sw = [Diagnostics.Stopwatch]::StartNew()
          $deadline = (Get-Date).AddMinutes(50); $game = $null; $n = 0
          while ((Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 10; $n++
            $game = Get-Process RecRoom -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
            if ($game) { break }
            if ($l.HasExited -and $l.ExitCode -ne 0) {
              Get-Content "$env:OUT\logs\launcher.*.txt" -Tail 60
              & .github\duo-2026\runscript.ps1 -ProcId 0 -Script "shot:launch_failed"
              throw "Launcher failed with exit $($l.ExitCode) after $($sw.Elapsed)"
            }
            if ($n % 6 -eq 0) {
              & "$env:GITHUB_WORKSPACE\.github\duo-2026\runscript.ps1" -ProcId 0 -Script "shot:launching_$n"
              Get-Process RecRoom, Injector, RipoTeamLauncher, FluxRec-Setup -ErrorAction SilentlyContinue | Select-Object Id, ProcessName | Format-Table | Out-String | Write-Host
            }
          }
          Get-Content "$env:OUT\logs\launcher.stdout.txt" -Tail 30 -ErrorAction SilentlyContinue
          if (-not $game) { throw "RecRoom.exe never showed a window" }
          Write-Host "game pid $($game.Id) window up: '$($game.MainWindowTitle)'"
          $game.Id | Set-Content D:\game.pid
          "first_launch_to_window_seconds=$($sw.Elapsed.TotalSeconds)" | Set-Content "$env:OUT\launch-timing.txt"
          foreach ($file in 'RecRoom.exe','Injector.exe','2026patch.dll','2026patch.ini') {
            if (-not (Test-Path (Join-Path $env:GAME_DIR $file))) { throw "Game install missing $file" }
          }
          # Service absence is diagnostic, not a pre-launch install requirement.
          $service = Get-Service RefereeClientApp -ErrorAction SilentlyContinue
          Write-Host "RefereeClientApp present: $([bool]$service)"
          & .github\duo-2026\runscript.ps1 -ProcId $game.Id -Script "shot:first_game_window"
          "BOOT_EPOCH=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())" | Out-File $env:GITHUB_ENV -Append

      - name: Login + go to room (UI script)
        shell: pwsh
        timeout-minutes: 25
        run: |
          $procId = [int](Get-Content D:\game.pid)
          $f = ".github\duo-2026\p$env:PLAYER.txt"
          if (-not (Test-Path $f)) { $f = ".github\duo-2026\login.txt" }
          Write-Host "script file: $f"
          & .github\duo-2026\runscript.ps1 -ProcId $procId -Script (Get-Content $f -Raw)
          if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { Write-Host "::warning::game process exited during login script" }

      # Remote control: instead of baking every click into a commit (one 25-minute install per
      # try), the job polls p<N>.txt on the ci/duo-ctl branch (NOT a trigger branch, so pushing
      # commands never cancels this run). Each time that file changes, its runscript actions run
      # against the live client, shots land in shots/ctl_<n>/, logs are collected and everything
      # is force-pushed to ci/duo-2026-out-p<N>. The shard API is polled throughout (rendezvous).
      # A line '#stop' in the command file ends the loop.
      - name: Remote control loop + shard poll (rendezvous)
        shell: pwsh
        timeout-minutes: 80
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          $procId = [int](Get-Content D:\game.pid)
          $mins = if ($env:CTL_MINUTES) { [int]$env:CTL_MINUTES } else { 60 }
          $log = "$env:OUT\shard-poll.jsonl"
          $ctlUrl = "https://api.github.com/repos/${{ github.repository }}/contents/p$env:PLAYER.txt?ref=ci/duo-ctl"
          $hdr = @{ Authorization = "Bearer $env:GH_TOKEN"; Accept = 'application/vnd.github.raw'; 'User-Agent' = 'duo-ctl' }
          # The raw media type comes back as bytes in pwsh 7, so decode explicitly. (Don't name a
          # function 'H' — that's the Get-History alias.)
          function Get-Ctl { try { $r = Invoke-WebRequest $ctlUrl -Headers $hdr -TimeoutSec 20 -UseBasicParsing; return [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) } catch { return '' } }
          function Get-TextHash([string]$t) { if (-not $t) { return '' }; $b = [Text.Encoding]::UTF8.GetBytes($t); return ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b))) }
          $last = Get-TextHash (Get-Ctl)
          Write-Host "ctl baseline hash: $last"
          "ready run=${{ github.run_id }} player=$env:PLAYER t=$((Get-Date).ToUniversalTime().ToString('o'))" | Set-Content "$env:OUT\ctl-status.txt"
          & .github\duo-2026\runscript.ps1 -ProcId $procId -Script "shot:ctl_ready" | Out-Null
          & .github\duo-2026\collect.ps1; & .github\duo-2026\publish.ps1
          $deadline = (Get-Date).AddMinutes($mins); $i = 0; $n = 0; $together = 0
          while ((Get-Date) -lt $deadline) {
            $i++
            $row = [ordered]@{ t = (Get-Date).ToUniversalTime().ToString('o'); player = $env:PLAYER }
            foreach ($id in @($env:MY_ID, $env:OTHER_ID)) {
              try { $r = Invoke-RestMethod "$env:MATCH_API/tachyon/shard?id=$id" -TimeoutSec 20; $row["s$id"] = $r.shard; $row["i$id"] = $r.roomInstanceId }
              catch { $row["s$id"] = "ERR: $($_.Exception.Message)" }
            }
            try { $rl = Invoke-RestMethod "$env:MATCH_API/relay/tachyon" -TimeoutSec 20; $row.relay = $rl.hostPort; $row.relayLive = $rl.live } catch { $row.relay = "ERR" }
            $row.alive = [bool](Get-Process -Id $procId -ErrorAction SilentlyContinue)
            ($row | ConvertTo-Json -Compress) | Tee-Object -FilePath $log -Append | Write-Host
            $a = $row["s$env:MY_ID"]; $b = $row["s$env:OTHER_ID"]
            if ($a -like 'i*' -and $a -eq $b) { $together++ } else { $together = 0 }
            if ($together -eq 2) { & .github\duo-2026\runscript.ps1 -ProcId $procId -Script "shot:together_$i" | Out-Null; & .github\duo-2026\collect.ps1; & .github\duo-2026\publish.ps1 }
            $cmd = Get-Ctl; $h = Get-TextHash $cmd
            if ($cmd -and $h -ne $last) {
              $last = $h; $n++
              Write-Host "=== ctl command set $n ==="
              "running set $n at $((Get-Date).ToUniversalTime().ToString('o'))" | Set-Content "$env:OUT\ctl-status.txt"
              & .github\duo-2026\runscript.ps1 -ProcId $procId -Script $cmd -ShotDir "$env:OUT\shots\ctl_$n" *>&1 | Tee-Object -FilePath "$env:OUT\ctl_$n.txt" | Write-Host
              "done set $n at $((Get-Date).ToUniversalTime().ToString('o')) run=${{ github.run_id }}" | Set-Content "$env:OUT\ctl-status.txt"
              & .github\duo-2026\collect.ps1; & .github\duo-2026\publish.ps1
              if ($cmd -match '(?m)^\s*#stop') { Write-Host "stop requested"; break }
            } elseif ($i % 8 -eq 0) {
              & .github\duo-2026\runscript.ps1 -ProcId $procId -Script "hold:A,0.2; hold:D,0.2" | Out-Null
            }
            if (-not $row.alive) { Write-Host "::warning::game process gone"; & .github\duo-2026\collect.ps1; & .github\duo-2026\publish.ps1; break }
            Start-Sleep -Seconds 15
          }
          $rows = Get-Content $log | ForEach-Object { $_ | ConvertFrom-Json }
          $same = $rows | Where-Object { $_."s$env:MY_ID" -like 'i*' -and $_."s$env:MY_ID" -eq $_."s$env:OTHER_ID" }
          $summary = "player $env:PLAYER ($env:DUO_USER, id $env:MY_ID): $($rows.Count) polls, $(@($same).Count) with both accounts in the same i<N> shard"
          Write-Host $summary
          "### $summary" | Out-File $env:GITHUB_STEP_SUMMARY -Append
          '```' | Out-File $env:GITHUB_STEP_SUMMARY -Append
          Get-Content $log | Select-Object -Last 25 | Out-File $env:GITHUB_STEP_SUMMARY -Append
          '```' | Out-File $env:GITHUB_STEP_SUMMARY -Append
          if (@($same).Count -eq 0) { throw 'Duo proof failed: accounts never shared an i<N> shard. Inspect shots and room logs.' }
          if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { throw 'Game exited before duo proof completed' }

      - name: Collect logs
        if: always()
        shell: pwsh
        run: |
          $procId = [int](Get-Content D:\game.pid -ErrorAction SilentlyContinue)
          & .github\duo-2026\runscript.ps1 -ProcId $procId -Script "shot:final" | Out-Null
          & .github\duo-2026\collect.ps1 -Summary

      - name: Upload artifacts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: duo2026-p${{ matrix.player }}
          path: D:\out
          retention-days: 7

      - name: Publish shots + logs to branch (readable without artifact download)
        if: always()
        shell: pwsh
        env:
          GH_TOKEN: ${{ github.token }}
        run: '& .github\duo-2026\publish.ps1'
