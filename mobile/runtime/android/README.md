# Flux Rec Android packaging and runtime

## Assemble the one-APK candidate

Run **Assemble Flux Rec standalone Android APK** (`.github/workflows/build-android-standalone.yml`) on `main` with publication off. It joins the pinned `part-aa` and `part-ab` release assets from `fluxrec-android-v1`, merges the base, ABI split and Unity asset packs, applies Flux Rec branding, and verifies that the asset and native-library payloads are preserved. It keeps the result under the size budget for a single GitHub release asset. It does not patch the game or run the split patcher again.

The workflow signs with the existing Flux Rec identity (`fluxrec-mobile`). Configure these repository **Actions secrets** using the original keystore, not a new or disposable key:

- `FLUXREC_ANDROID_KEYSTORE_B64`: base64 of the keystore file.
- `FLUXREC_ANDROID_KEYSTORE_PASSWORD`: keystore password.
- `FLUXREC_ANDROID_KEY_PASSWORD`: key password, only if different from the keystore password.

Do not commit the keystore or pass its passwords as workflow inputs. Package-manager signatures are checked after signing. The signed candidate is not a public release. Public release and the direct website download remain blocked until the same signed APK has installed and launched directly into the game, and the published download bytes are verified against the candidate checksum. The iOS release is separate.

## Build the experimental ARM64 runtime

This produces the project-owned runtime library, not the Unity game. The hook was originally written for the 2025 client; 2026 compatibility is not confirmed. It redirects only HTTPS requests to the exact `ns.rec.net` authority to the configured Flux Rec name server and supplies Flux Rec's Photon settings. It leaves normal certificate validation intact. The name server must have a certificate chain trusted by the client and valid for that hostname.

Requirements: Android NDK r27 or newer, CMake 3.22 or newer, Ninja, and Git.

```powershell
cmake -S . -B build -G Ninja `
  -DCMAKE_TOOLCHAIN_FILE="$env:ANDROID_NDK/build/cmake/android.toolchain.cmake" `
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-26
cmake --build build
```

The result is `build/libfluxrec_mobile.so`. For authorized local development with a split package, use the complete split set and the same persistent signing certificate for all splits. A different signing certificate cannot update an app already installed under the same package name. Do not remove any installed game or its data to work around that mismatch. Do not distribute any game files without authorization.
