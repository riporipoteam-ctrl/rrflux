# Flux Rec Android — legitimate route (no re-signing)

## Why
The 2026 game build (2026032301) contains PairIP integrity protection.
Re-signing the splits crashes ~1s after launch (SIGSEGV in libpairipcore.so,
CI-proven). So the game is installed **untouched, original signature intact**.

## How it works
1. Companion app "Flux Rec" (this module) downloads the original signed
   bundle `RecRoom_2026032301.xapk.zip` (1,441,285,326 bytes) with
   Range-resume + retries, extracts the .xapk, installs all splits together
   via PackageInstaller. Splits are never modified or re-signed.
2. Companion starts a DNS-only `VpnService` scoped to the game package
   (`addAllowedApplication`). Only DNS traffic enters the TUN.
   - `ns.rec.net` A queries are answered with the resolved IP of
     `ns.ripo-ripoteam.workers.dev`; AAAA gets an empty answer (force IPv4).
   - All other queries are forwarded to 1.1.1.1 unchanged.
3. Game bootstraps from the Flux name server, which returns all service
   endpoints as `*.ripo-ripoteam.workers.dev` URLs (verified live
   2026-12-14: `GET https://ns.ripo-ripoteam.workers.dev/` returns the
   Accounts/API/Auth/... endpoint map). No other host needs redirecting.
4. Companion launches the game.

## Limits / unproven (must test on a real phone)
- **TLS name mismatch**: game opens TLS to `ns.rec.net` at the worker IP;
  the certificate presented is for `*.workers.dev`. The old hook accepted
  the certificate explicitly, so acceptance without the hook is UNPROVEN.
  Sandbox egress MITM prevented a real TLS test from the build machine.
  If the game rejects it, this route fails at bootstrap and the remaining
  legitimate options are a user-installed CA (apps targeting SDK 24+ do not
  trust user CAs by default) or an authorized build.
- **Photon AppIds**: without the hook, Photon Realtime/Voice/Chat use the
  game's original AppIds, not Flux Rec's. Login/rooms/voice may not reach
  Flux Rec Photon apps even if HTTP bootstrap works.
- **Download source**: original bundle is fetched from the third-party
  archive release (itsidoz61/RecRoomFiles Android-May-2026). Hosting our
  own copy of the untouched splits would remove that dependency.
- VPN consent + install permission are one-time Android system prompts;
  "one tap" = Play tap + those system confirms on first run.

## Proof so far
- Java sources parse-check OK (javalang); full Gradle build runs in CI
  workflow `build-android-installer.yml` (publishes FluxRec-Installer.apk
  to release `fluxrec-android-installer`).
- Name-server endpoint map verified live (above).
- Original bundle asset verified: size 1,441,285,326 bytes, direct
  download URL returns the zip.
- NOT yet proven: install + launch + login on a real device.

## v0.5.0 companion fix

- ALL `*.rec.net` DNS (apex and every subdomain, not only `ns.rec.net`)
  is answered locally with every IPv4 address of
  `ns.ripo-ripoteam.workers.dev`. A queries get those IPs; AAAA/HTTPS/
  other types get an empty NOERROR so clients fall back to A.
  `rec.net` queries are NEVER forwarded to an upstream resolver
  (SERVFAIL if no workers.dev IPs are known, still not forwarded).
  Non-rec.net queries are forwarded to 1.1.1.1 as before.
- The workers.dev IPs are resolved BEFORE the VPN TUN is established,
  so resolution cannot be captured by our own DNS interceptor.
  If resolution fails, the VPN does not start and the game is not launched.
- The game launches only after the VPN broadcasts ready
  (resolved + TUN established + pump running), with a 30s timeout
  that cancels the launch. No blind timed launch.
- Any stale game process is killed (`killBackgroundProcesses`,
  `KILL_BACKGROUND_PROCESSES`) before starting the VPN and again
  right before launch, so it cannot keep cached real rec.net answers.
- Every DNS query is logged (Logcat tag `FluxVpn`, `DNS ...`) and
  shown in the companion's dark UI DNS log panel.
- Dark UI with the Flux Rec logo; launcher/round icons and the UI logo
  are generated in `build-android-installer.yml` from
  `game/installer/assets/fluxrec-logo-transparent-v2.png`
  (mipmap-*/ic_launcher*.png, drawable-nodpi/fluxrec_logo.png).
  Generated icons are not committed; local builds need that step first.
