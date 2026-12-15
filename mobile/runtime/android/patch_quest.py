#!/usr/bin/env python3
"""Inject the Flux Rec ARM64 hook into a Quest standalone APK and re-sign it.

Quest has no Google Play PairIP licence check, so the patched APK can be
sideloaded (SideQuest / Unknown Sources). The OBB is shipped unchanged
alongside the APK; it is not modified by this script.
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

try:
    import lief
except ImportError as exc:  # pragma: no cover - environment prerequisite
    raise SystemExit("Install the package dependency first: python -m pip install lief==0.17.3") from exc

ARM_LIB = "lib/arm64-v8a/libmain.so"
HOOK_LIB = "lib/arm64-v8a/libfluxrec_mobile.so"


def run(*args: str) -> None:
    subprocess.run(list(args), check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--hook", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--build-tools", required=True, type=Path)
    parser.add_argument("--keystore", required=True, type=Path)
    parser.add_argument("--password", required=True)
    parser.add_argument("--key-password", default=None)
    parser.add_argument("--alias", default="fluxrec-mobile")
    args = parser.parse_args()

    zipalign = args.build_tools / "zipalign"
    apksigner = args.build_tools / "apksigner"

    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        orig = root / "libmain.so"
        patched = root / "libmain.patched.so"
        with zipfile.ZipFile(args.apk) as z, z.open(ARM_LIB) as s, orig.open("wb") as d:
            shutil.copyfileobj(s, d)
        binary = lief.parse(str(orig))
        print("libmain libs before", list(binary.libraries))
        if "libfluxrec_mobile.so" not in list(binary.libraries):
            binary.add_library("libfluxrec_mobile.so")
        binary.write(str(patched))
        print("libmain libs after", list(lief.parse(str(patched)).libraries))

        unsigned = root / "unsigned.apk"
        aligned = root / "aligned.apk"
        replacements = {ARM_LIB: patched, HOOK_LIB: args.hook}
        names: set[str] = set()
        with zipfile.ZipFile(args.apk) as incoming, zipfile.ZipFile(
            unsigned, "w", allowZip64=True
        ) as outgoing:
            for item in incoming.infolist():
                upper = item.filename.upper()
                if upper.startswith("META-INF/") and upper.endswith(
                    (".RSA", ".DSA", ".EC", ".SF", "MANIFEST.MF")
                ):
                    continue
                names.add(item.filename)
                if item.filename in replacements:
                    info = zipfile.ZipInfo(item.filename, item.date_time)
                    info.compress_type = zipfile.ZIP_STORED
                    info.external_attr = item.external_attr
                    with replacements[item.filename].open("rb") as s, outgoing.open(
                        info, "w", force_zip64=True
                    ) as d:
                        shutil.copyfileobj(s, d, 1024 * 1024)
                else:
                    with incoming.open(item) as s, outgoing.open(
                        item, "w", force_zip64=True
                    ) as d:
                        shutil.copyfileobj(s, d, 1024 * 1024)
            for name, path in replacements.items():
                if name in names:
                    continue
                info = zipfile.ZipInfo(name)
                info.compress_type = zipfile.ZIP_STORED
                info.external_attr = 0o755 << 16
                with path.open("rb") as s, outgoing.open(info, "w", force_zip64=True) as d:
                    shutil.copyfileobj(s, d, 1024 * 1024)

        run(str(zipalign), "-f", "-p", "4", str(unsigned), str(aligned))
        run(
            str(apksigner), "sign",
            "--ks", str(args.keystore),
            "--ks-key-alias", args.alias,
            "--ks-pass", f"pass:{args.password}",
            "--key-pass", f"pass:{args.key_password or args.password}",
            "--v2-signing-enabled", "true",
            "--v3-signing-enabled", "true",
            "--out", str(args.output),
            str(aligned),
        )
        run(str(apksigner), "verify", "--verbose", "--print-certs", str(args.output))

    digest = hashlib.sha256(args.output.read_bytes()).hexdigest()
    args.output.with_suffix(args.output.suffix + ".sha256").write_text(
        f"{digest}  {args.output.name}\n"
    )
    print(args.output, args.output.stat().st_size, digest)


if __name__ == "__main__":
    main()
