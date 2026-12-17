# Radio Update 50 — duo proof runbook (one run budget)

Surface (resolved): **Settings > Visuals "Flux Radio" card** (patch slice B,
`Radio.inc`), not the native Radio prop. Screenshot that surface only.

## Preconditions (all before the run; no Workers probing)
1. Station MP3s uploaded as a public GitHub Release `radio-update50`
   (9 files + manifest, sizes match, one Range GET each = 206). Patch URLs
   already point at `riporipoteam-ctrl/rrflux/releases/download/radio-update50/`.
2. Candidate launcher from a draft rrflux PR build (patch branch bumped,
   Cargo stays 1.1.49, PR NOT merged): note its build run id.
3. Baseline: v1.1.49 itself is unproven — if it has not passed a duo yet,
   that baseline run comes first. Do not stack radio on an unproven baseline.
4. `DUO_PASSWORD` repo secret set (ci/duo-2026 workflow throws without it).

## Workflow changes still needed (browser step — see below)
In `.github/workflows/game-duo-2026.yml` on **ci/duo-2026** (push there
triggers the run; main's copy only serves workflow_dispatch):
- `concurrency.cancel-in-progress: true -> false` (stray push must not kill
  a proof run mid-install).
- Seed step before Launch (after "Seed Flux theme"), P1 only:
  ```yaml
      - name: Seed radio.txt (P1 enabled, P2 default-off control)
        if: matrix.player == 1
        shell: pwsh
        run: |
          $d = "$env:LOCALAPPDATA\FluxRec"; New-Item -ItemType Directory $d -Force | Out-Null
          Set-Content -Path (Join-Path $d 'radio.txt') -Value "1`nvol=0.5"
          Get-Content (Join-Path $d 'radio.txt')
  ```
  P2 must have NO radio.txt and no FLUXREC_ENABLE_RADIO.
- After "Verify actual UI screens" step:
  ```yaml
      - name: Radio Update 50 proof (Settings > Visuals Flux Radio)
        continue-on-error: true
        shell: pwsh
        timeout-minutes: 30
        run: '& .github\duo-2026\radio-proof.ps1'
  ```
- `config.env`: `CTL_MINUTES=25` (currently 10) for ctl steering.

## The one run
Dispatch/push with `launcher_tag=run:<candidate-build-run-id>`
(config.env no longer overrides the tag on ci/duo-2026 — dispatch input is
the one knob). Order inside the run: login -> Rec Center join (Room phase,
both players, same shard) -> Features -> radio-proof.ps1.
Steer via ci/duo-ctl off live shots if OCR misses the card; do not re-roll.

## Pass criteria (screenshots + logs, both clients; SHIP-CHECKLIST §3)
- Rec Center: rc/together shots in-room, same `i<N>` shard >=2 polls,
  no 18% hang/crash.
- P2 control: `radio_*_control_visuals` no card/stations;
  log `[Radio] disabled (default)`, no pick/playing/enabled after.
- P1 card: `radio_*_card` Off + 9 names readable; log enabled-by-radio.txt
  + card built/adopted.
- Stations 42-50: nine `radio_*_station_<id>` shots, each log
  `[Radio] pick <id> ... pos=` -> `[Radio] playing <id> ... len≈<manifest dur>`
  (42:1987.0 43:2003.4 44:2003.0 45:1987.1 46:1808.5 47:1632.7
   48:1795.1 49:1811.0 50:2632.6).
- Switch/Off shot + `[Radio] pick Off`/`off (` line.
- collect.ps1 `radio-digest.txt` in both out branches; zero pump faults.

## NOT covered by this one run (explicit deferrals, need owner OK / 2nd run)
Sync (P2 enable + same station, pos within 2s), kill switch
(FLUXREC_DISABLE_RADIO=1 relaunch), 404 failure fallback (duo-only table),
20-min soak, buffer/seek >15min pos timing if no station qualifies.
P2 cannot be enabled mid-run (ctl is runscript-only, no shell/relaunch),
so sync/kill are a second candidate run by construction.

## Fail/abort
Any `[Radio] resolve missing/failed`, wrong-overload latch, Rec Center
crash, 18% hang or pump fault stops the slice. No RVA guessing, no
default-off ship "to test on players", no launcher bump.
