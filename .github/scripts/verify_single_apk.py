#!/usr/bin/env python3
"""Fail-closed gate for a standalone (single-APK) Flux Rec Android build.

Catches the budget203 black-screen defect: a base-only candidate APK
published without the UnityDataAssetPack / UnityStreamingAssetsPack fused
in. Such an APK installs and shows the splash/logo, then black-screens
because most Addressables bundles referenced by assets/aa/catalog.bin are
absent (budget203: 1,404 of 2,787 catalog bundles missing).

Usage: verify_single_apk.py <apk> [--max-missing N]
Exit 0 only if every check passes. Prints one line per check.
"""
import re
import sys
from zipfile import ZipFile

# Merged reference (diag/apk-single, got131 base + both packs fused):
#   15,570 entries, 15,343 extracted asset files, 2,730 bundles.
# Catalog references 2,787 bundles; the residual (<=57) are not in either
# pack and are treated as remote/CDN bundles. Budget203 misses 1,404.
MAX_MISSING_DEFAULT = 100
MIN_ENTRIES = 15000
MIN_BUNDLES = 2600
MIN_SIZE = 2_200_000_000  # merged reference: 2,464,972,784 bytes


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    max_missing = MAX_MISSING_DEFAULT
    for a in sys.argv[1:]:
        if a.startswith("--max-missing="):
            max_missing = int(a.split("=", 1)[1])
    if len(args) != 1:
        print("usage: verify_single_apk.py <apk> [--max-missing=N]")
        return 2
    path = args[0]
    import os

    size = os.path.getsize(path)
    z = ZipFile(path)
    names = z.namelist()
    bundles = {n.split("/")[-1] for n in names if n.endswith(".bundle")}
    catalog = z.read("assets/aa/catalog.bin")
    refs = {x.decode() for x in re.findall(rb"[0-9a-f]{32}\.bundle", catalog)}
    missing = refs - bundles
    manifest = z.read("AndroidManifest.xml").decode("utf-16le", errors="ignore")

    checks = [
        ("size>=2.2GB (fused packs present)", size >= MIN_SIZE, f"{size} bytes"),
        ("entries>=15000", len(names) >= MIN_ENTRIES, f"{len(names)} entries"),
        ("bundles>=2600", len(bundles) >= MIN_BUNDLES, f"{len(bundles)} bundles"),
        (
            f"catalog bundles missing<={max_missing}",
            len(missing) <= max_missing,
            f"{len(missing)} of {len(refs)} catalog bundles missing",
        ),
        (
            "hook lib present",
            "lib/arm64-v8a/libfluxrec_mobile.so" in names,
            "lib/arm64-v8a/libfluxrec_mobile.so",
        ),
        (
            "no split requirement in manifest",
            "com.android.vending.splits.required" not in manifest,
            "APKEditor merge sanitizes this; base-only APK still declares it",
        ),
    ]
    ok = True
    for label, passed, detail in checks:
        print(f"{'PASS' if passed else 'FAIL'}  {label}: {detail}")
        ok = ok and passed
    print("VERDICT", "PASS" if ok else "FAIL - do not publish")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
