# Android auto-update like PC — design + prepared implementation

Date: 2026-12-26. Current state: budget204 APK (Gofile SeqPxDBh) is a
one-off manual build at PC v1.1.90 level; PC is now v1.1.92 (rooms
workers.dev host fix). Android has no launcher wrapper — it is the patched
Unity APK with `libfluxrec_mobile.so` hook — so the updater must live in
the hook, not in a separate app. Companion app must not be required
(Ripoyt rule: one APK, open, play; companion updates must not force game
re-download).

## Key insight: almost no update needs a reinstall

PC launcher releases change: server/rooms host, failover, catalog flags,
Watch cache — all hook `.so` + config on Android, kilobytes-to-megabytes.
Unity data/bundles (the 2.47 GB) change rarely. So two tiers:

1. **Patch tier (default, silent):** hook checks manifest on launch,
   downloads small patch bundle (new hook `.so` + `config.json`),
   SHA-256 verified, staged in `filesDir/fluxrec-patch/`, loader stub
   dlopens newest `.so` next launch. No prompt, no reinstall, login/data
   untouched. v1.1.90 → v1.1.92 rooms-host fix is exactly this tier.
2. **APK tier (rare):** Unity/bundle changes or below `minSupportedVersion`.
   In-game dialog "Flux Rec vX is ready [Update now] [Later]", resumable
   download, SHA-256 verified, Android install intent. Same signing key +
   higher versionCode = in-place upgrade, data preserved. Needs
   `REQUEST_INSTALL_PACKAGES` in game manifest + one-time user grant of
   "install unknown apps" for Flux Rec (Android requirement, cannot bypass).

Failure rule copied from PC updater: any check/download/hash failure logs
and launches installed version. Never strand the player.

## One-time bootstrap: budget205

budget204 cannot update itself (no updater inside). One more full APK:
budget204 + gotfix205 (updater `.so`, loader stub, manifest permission +
FileProvider, `versionName=1.1.92`, `versionCode=1001092`, rooms
workers.dev host) → after that, patch tier forever. Install over
budget204, no uninstall (same key).

## Version endpoint

`GET https://ns.ripo-ripoteam.workers.dev/android-version.json`
(already-used discovery host, cached, ~600 B). Schema/example:
`android-version.example.json`. Fields: version, versionCode,
minSupportedVersion, patchCoversGap, patchUrl/Sha256, apkUrl/Sha256/Size,
notes, publishedAt. Also uploaded to each launcher GitHub release as
fallback/audit copy.

Version scheme: launcher version is the single source of truth.
`versionCode = major*1_000_000 + minor*1_000 + patch` (1.1.92 → 1001092),
implemented identically in `native/fluxrec_version.h` and CI.

## Pipeline: auto-rebuild on launcher release

`workflows/android-autoupdate.yml`: triggers on release published with tag
`ripo-team-launcher-v*` (plus manual dispatch), extracts version from tag,
runs proven budget204 pipeline parameterised (gotfix chain, pack fuse,
verify_single_apk gate, redroid Login gate) as reusable workflow, publishes
patch bundle + manifest to that same release, updates ns manifest.
Android can then never drift behind PC: shipping PC automatically ships
the Android patch.

**Hosting constraint (proven):** full APK ~2.47 GB exceeds GitHub release
asset limit 2 GiB — APK tier cannot live on GitHub. Patch bundle (<5 MB)
can. APK host options: Cloudflare R2 free tier 10 GB on existing account
(recommended, `ANDROID_APK_BASE_URL` repo var), or split parts reassembled
by updater. Gofile links expire — not suitable as permanent apkUrl.

## Files prepared

- `native/fluxrec_version.h` — version parse/compare/decision, host-tested.
- `native/fluxrec_updater.cpp` — launch-thread manifest check, patch
  staging, APK prompt/install decision logic (JNI wrappers declared,
  to implement in `fluxrec_updater_jni.cpp` during integration).
- `workflows/android-autoupdate.yml` — release-triggered pipeline.
- `android-version.example.json` — manifest for v1.1.92.
- `tests/test_version.cpp` — proof.

## Proof run locally

`g++ -std=c++17 -Wall -Wextra tests/test_version.cpp && ./test` →
`ALL_VERSION_TESTS_OK` (1.1.90→1.1.92 patch decision, mandatory floor,
malformed input). Manifest JSON parses; workflow YAML parses.

## Integration steps for browser/GitHub lane (not done here)

1. gotfix205 script: inject updater + loader stub into runtime, manifest
   permission/FileProvider, versionName/Code from CI env.
2. Implement `fluxrec_updater_jni.cpp` wrappers (URL GET, download+SHA,
   AlertDialog, FileProvider install intent) via UnityPlayer activity.
3. Extract budget204 workflow into reusable workflow; add
   android-autoupdate.yml to rrflux main.
4. ns worker route `/android-version.json` (KV/config), deploy.
5. Build budget205 at 1.1.92, redroid gate + Login screenshot, publish
   patch bundle + manifest, give Ripoyt one-time APK link; verify on his
   phone: install over budget204, next patch applies silently.
6. Decide APK host (R2 recommended) before first APK-tier update is needed;
   patch tier works without it.

Not claimed: nothing deployed, no APK built, phone proof owed after
budget205. Android still not on download page / not announced.
