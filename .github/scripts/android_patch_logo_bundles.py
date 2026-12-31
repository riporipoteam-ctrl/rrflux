#!/usr/bin/env python3
"""Apply pre-patched Flux Rec snow-logo bundles to the Android APK.

ROOT-CAUSE FIX (2026-12-31, runs #21-#25): patching the logo bundles
inside CI with UnityPy kept dying with SIGSEGV in native dependencies
(astc_encoder first, then intermittent crashes in UnityPy's other
native libs) even after removing the codec, pinning versions and
retrying 5x in fresh processes. Local x86 patching with the exact
same code passes every time, so the bundles are now patched ONCE
locally, verified (exact snow logo, every other object
byte-identical), xz-compressed + base64'd into
.github/scripts/logo-bundles/, and CI only applies them with the
Python standard library. No UnityPy, no Pillow, no native code, no
pip installs in this step -- nothing left to segfault.

Usage: android_patch_logo_bundles.py <merged-raw.apk> [logo.png]
The logo argument is accepted for compatibility and ignored; the
exact snow logo is already baked into the pre-patched bundles.
Chunk files are read from /tmp/logo-bundles/ (budget205_exec.py
fetches them from origin/main) or, when run from a checkout, from
logo-bundles/ next to this script.

2026-12-31 crop fix: the f124 bundle now patches FOUR textures like PC
(apply_fluxrec_logo.py + apply_fluxrec_tiling.py): RecRoomLogo_Sprite,
RecRoomLogo_Sprite_Shadow, rr_tiling_logo and the login background
Graphic_RRLogoTilingBackground_16x9_Beige. The snow logo is fitted
inside the sprite's m_RD.textureRect window (20,161)-(1004,863), NOT
the texture alpha bbox: the stock mark's faint glow makes the alpha
bbox full-height (1024) while the UI only samples the 984x702 window,
which cropped the top/bottom of the logo on the phone. Regenerate with
make_android_logo_bundles.py; never fit to the alpha bbox.

Fails loudly if a stock bundle hash differs from the one the
pre-patched bundle was derived from, so a future game update can
never silently ship a stale bundle.
"""
import base64
import hashlib
import lzma
import os
import subprocess
import sys
import tempfile
import zipfile

# entry -> (stock sha256, patched sha256, patched size)
TARGETS = {
    "assets/aa/Android/6f30dd6f3c79b440aa7d68c3cb041eef.bundle": (
        "f7e40813db43fe9dc91a2a9dc1314bb54069cb915b8d5cb69d43f840cfc26921",
        "8d3092dc415170b98631f220d9181b79f2005333bff2b189024fbbfecdc2e049",
        7580775,
    ),
    "assets/aa/Android/f124b399caea956fb2ae85b8413c07d2.bundle": (
        "378b0dc8a051ea5938a6f950fa622bc1314c0b4e712d0294a4b416ac0ceea415",
        "1c3c55b151b15d18f19c9da63302b9bccb32b4ce20ecc4e0739131b5ea4e5851",
        29152789,
    ),
}


def chunk_dir():
    for cand in ("/tmp/logo-bundles",
                 os.path.join(os.path.dirname(os.path.abspath(__file__)), "logo-bundles")):
        if os.path.isdir(cand):
            return cand
    raise SystemExit("logo-bundles chunk dir not found (/tmp/logo-bundles)")


def main():
    apk = sys.argv[1]
    src = chunk_dir()
    with zipfile.ZipFile(apk) as z:
        names = z.namelist()
        for entry, (stock_sha, _, _) in TARGETS.items():
            data = z.read(entry)
            got = hashlib.sha256(data).hexdigest()
            if got == TARGETS[entry][1]:
                print(f"already patched {entry}", flush=True)
                continue
            if got != stock_sha:
                raise SystemExit(
                    f"stock bundle changed, refusing stale pre-patched bundle: "
                    f"{entry} sha256={got} expected {stock_sha}")
    with tempfile.TemporaryDirectory(dir=".") as td:
        for entry, (_, patched_sha, patched_size) in TARGETS.items():
            base = os.path.basename(entry) + ".xz.b64"
            parts = sorted(p for p in os.listdir(src) if p.startswith(base))
            if not parts:
                raise SystemExit(f"pre-patched bundle chunks missing: {base}")
            blob = b"".join(open(os.path.join(src, p), "rb").read() for p in parts)
            raw = lzma.decompress(base64.b64decode(blob))
            if len(raw) != patched_size or hashlib.sha256(raw).hexdigest() != patched_sha:
                raise SystemExit(f"pre-patched bundle corrupt: {entry}")
            if raw[:7] != b"UnityFS":
                raise SystemExit(f"pre-patched bundle not UnityFS: {entry}")
            dest = os.path.join(td, entry)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(raw)
            print(f"prepatched {entry} {patched_size} bytes sha256 ok", flush=True)
        subprocess.run(["zip", "-q", "-D", os.path.abspath(apk), "-r", "assets"],
                       cwd=td, check=True)
    with zipfile.ZipFile(apk) as z:
        after = z.namelist()
        assert len(after) == len(names), (len(names), len(after))
        for entry, (_, patched_sha, _) in TARGETS.items():
            got = hashlib.sha256(z.read(entry)).hexdigest()
            assert got == patched_sha, (entry, got)
    print(f"LOGO_BUNDLES_OK bundles={len(TARGETS)} entries={len(after)}", flush=True)


if __name__ == "__main__":
    main()
