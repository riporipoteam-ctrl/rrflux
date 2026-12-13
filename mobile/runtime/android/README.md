# Flux Rec Android runtime patch

This folder builds the experimental native ARM64 runtime for a user-supplied Android client. It is not the Unity game source. The runtime was originally written for the 2025 client; the 2026 client is not confirmed compatible. The split XAPK route below is not the standalone Android release path.

The runtime resolves IL2CPP classes and methods while the client is running. It redirects only HTTPS requests to the exact `ns.rec.net` authority to the configured Flux Rec name server and supplies Flux Rec's Photon settings. It leaves normal certificate validation intact. The configured name server must have a certificate chain trusted by the client and valid for that hostname.

## Build the native library

Requirements: Android NDK r27 or newer, CMake 3.22 or newer, Ninja, and Git.

```powershell
cmake -S . -B build -G Ninja `
  -DCMAKE_TOOLCHAIN_FILE="$env:ANDROID_NDK/build/cmake/android.toolchain.cmake" `
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-26
cmake --build build
```

The result is `build/libfluxrec_mobile.so`. For authorized local development with a split package, the package must include the complete split set, and all splits must use the same persistent signing certificate. A different signing certificate cannot update an app already installed under the same package name. Do not remove any installed game or its data to work around that mismatch.

## Standalone Android releases

A public one-APK release needs a build authorized and signed by the game publisher, with the full game bundled and the original integrity controls intact. The standalone release workflow does not merge or re-sign the legacy XAPK, and publication remains disabled pending a confirmed Samsung install and direct game launch. Do not distribute third-party game binaries without authorization.
