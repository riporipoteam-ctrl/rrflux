# Flux Rec — Windows Defender / SmartScreen mitigation

## What happened (2026-09-24)
On Armin's PC, Windows Security quarantined/removed a game file — almost
certainly `RecNetPlugin.dll` or the Goldberg `steam_api64.dll` (both are
classic heuristic targets: unsigned .NET DLL / emulator DLL). Without the
redirect plugin the client talks to the dead real backend and hangs at
"Connecting to server..." forever. Separately, SmartScreen flags every new
`FluxRec-Setup.exe` as "Unknown publisher" because we ship unsigned.

## What the installer now does automatically (game/installer/src/defender.rs)
1. **Defender exclusion, opt-in only (v1.1.20)** — silently adding
   exclusions is itself a top AV-heuristic trigger, so the game dir goes
   into `ExclusionPath` (+ process exclusions) only after the user
   consents in the setup guide (`.defender_exclusion_opt_in` marker) or
   sets `FLUXREC_DEFENDER_EXCLUSION=1`. Idempotent, verified, fail-soft.
2. **Self-heal on every launch** — the launcher verifies the plugin DLL,
   the Steam bypass, and the `ns.rec.net` mapping, and repairs them
   automatically (re-download / re-apply hosts / re-add exclusion).
3. **Unblock-File** on every internet-sourced file we write, so .NET/BepInEx
   never refuse to load a DLL over Mark-of-the-Web.
4. **Conditional hosts writes** — the hosts file is only touched when
   `ns.rec.net` does NOT already resolve to the backend (writing hosts is
   itself AV-suspicious).

## SmartScreen "Unknown publisher"
- Cause: the setup is Authenticode-unsigned (zero-spend rule: no cert).
- Free remediation: submit each release to Microsoft as a software
  developer at https://www.microsoft.com/en-us/wdsi/filesubmission
  ("incorrectly detected as malware"). Per-hash, manual review, takes days.
  There is no allowlist program.
- Reputation accrues per file hash for unsigned binaries: **every new
  version gets flagged again** until it builds install count. Keep the
  publisher metadata (winres version info) consistent across releases.
- What to tell players on the blue screen: click **More info → Run anyway**.

### Signing options (researched 2026-12-12)
Nothing free fully removes the warning for this launcher:
- **SignPath Foundation (free OSS signing)** — ineligible as-is: the repo
  has no OSI license, and their terms ban proprietary components and
  security-circumvention features. The setup embeds proprietary binaries
  (2026patch.dll, Injector.exe, game bundles) and writes Defender
  exclusions/hosts entries, so approval is unlikely even after adding a
  license. Publisher would also read "SignPath Foundation", not Ripo Team.
- **Azure Trusted/Artifact Signing** — $9.99/month Basic, cloud HSM, best
  SmartScreen behavior, individual-developer path exists. Blocked: needs
  an Azure subscription (credit card) + identity validation.
- **OV/EV certificates** — ~$65–700/year, hardware/cloud HSM mandatory
  since June 2023; since March/August 2024 EV no longer grants instant
  SmartScreen reputation — reputation still builds per certificate over
  downloads. Also needs a card.
- **What we do instead (free, shipped)**: complete + consistent version
  metadata and an application manifest (build.rs, v1.1.17), GUI-subsystem
  build, SHA256SUMS on every release, Microsoft false-positive submission
  per release, and reputation accrual by keeping one stable download URL.
  Full removal requires a paid signing identity; there is no legitimate
  bypass and we do not fake-sign.

## What we deliberately never do
Disable SmartScreen/Defender programmatically, stop security services, or
touch Tamper Protection. That is malware behavior and gets software flagged
*harder*. If Defender still quarantines a file, the launcher self-heals it,
or add the folder manually: Windows Security > Virus & threat protection >
Manage settings > Exclusions.
