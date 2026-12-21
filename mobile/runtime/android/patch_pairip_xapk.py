#!/usr/bin/env python3
"""Wrapper around pairip_pack.py that also swaps libpairipcore.so for the stub and neutralises PairIP's Java startup launcher.

patch_pairip.py writes the stub to <work>/libpairipcore-stub.so next to the
patched base APK; the original packer copies the ARM split straight from the
XAPK, so the stub has to be injected here while repacking. The apktool-decoded
tree from patch_pairip.py is still around next to the patched base APK, so the
StartupLauncher smali is made a no-op and the base APK rebuilt before packing.
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAIRIP_LIB = "lib/arm64-v8a/libpairipcore.so"


def find_options(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--patched-base", type=Path)
    parser.add_argument("--pairip-stub", type=Path)
    known, _ = parser.parse_known_args(argv)
    return known


def find_stub(options: argparse.Namespace) -> Path | None:
    if options.pairip_stub:
        return options.pairip_stub
    if options.patched_base:
        candidate = options.patched_base.parent / "libpairipcore-stub.so"
        if candidate.is_file():
            return candidate
    return None


def patch_startup_launcher(patched_base: Path) -> Path:
    decoded = patched_base.parent / "decoded"
    apktool = Path(os.environ.get("RUNNER_TEMP", "")) / "apktool.jar"
    java = shutil.which("java")
    if not (decoded.is_dir() and apktool.is_file() and java):
        print("startup-launcher patch skipped: decoded/apktool/java missing", flush=True)
        return patched_base
    for smali in sorted(decoded.glob("smali*")):
        target = smali / "com/pairip/StartupLauncher.smali"
        if not target.is_file():
            continue
        text = target.read_text(encoding="utf-8")
        match = re.search(r"\.method [^\n]*\blaunch\b[^\n]*\n.*?\n\.end method", text, re.S)
        if match is None:
            print("startup-launcher: launch method not found", flush=True)
            return patched_base
        header = match.group(0).splitlines()[0].strip()
        if not header.endswith(")V"):
            print(f"startup-launcher: launch does not return void: {header}", flush=True)
            return patched_base
        replacement = header + "\n    .locals 0\n\n    return-void\n.end method"
        target.write_text(text[: match.start()] + replacement + text[match.end():], encoding="utf-8")
        print(f"startup-launcher: {target} launch -> no-op", flush=True)
        out = patched_base.with_name(patched_base.stem + "-nostartup" + patched_base.suffix)
        if out.exists():
            out.unlink()
        subprocess.run([java, "-jar", str(apktool), "b", str(decoded), "-o", str(out)], check=True)
        print(f"startup-launcher: rebuilt {out} ({out.stat().st_size} bytes)", flush=True)
        return out
    print("startup-launcher: StartupLauncher.smali not found", flush=True)
    return patched_base


def main() -> None:
    spec = importlib.util.spec_from_file_location("pairip_pack", HERE / "pairip_pack.py")
    assert spec and spec.loader
    packer = importlib.util.module_from_spec(spec)
    sys.modules["pairip_pack"] = packer
    spec.loader.exec_module(packer)

    argv = list(sys.argv[1:])
    options = find_options(argv)
    if options.patched_base is not None and options.patched_base.is_file():
        new_base = patch_startup_launcher(options.patched_base)
        if new_base != options.patched_base:
            for i, value in enumerate(argv):
                if value == "--patched-base" and i + 1 < len(argv):
                    argv[i + 1] = str(new_base)
                    break

    stub = find_stub(options)
    if stub is not None and stub.is_file():
        stub = stub.resolve()
        print(f"pairip stub: {stub} ({stub.stat().st_size} bytes)", flush=True)
        original_copy = packer.copy_zip_without_signatures

        def copy_with_stub(source, target, replacements, crc_overrides=None):
            extra = dict(replacements)
            try:
                with zipfile.ZipFile(source, "r") as archive:
                    if PAIRIP_LIB in archive.namelist():
                        extra[PAIRIP_LIB] = stub
            except Exception as exc:
                print(f"pairip stub lookup skipped for {source}: {exc}", flush=True)
            return original_copy(source, target, extra, crc_overrides)

        packer.copy_zip_without_signatures = copy_with_stub
    else:
        print("WARNING: pairip stub not found; packing without it", flush=True)

    sys.argv = [sys.argv[0]] + argv
    packer.main()


if __name__ == "__main__":
    main()
