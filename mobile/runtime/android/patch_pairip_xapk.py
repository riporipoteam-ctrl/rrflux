#!/usr/bin/env python3
"""Wrapper around pairip_pack.py that also swaps libpairipcore.so for the stub.

patch_pairip.py writes the stub to <work>/libpairipcore-stub.so next to the
patched base APK, while the original packer copies the ARM split straight from
the XAPK, so the stub has to be injected here while repacking.
"""
from __future__ import annotations

import argparse
import importlib.util
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAIRIP_LIB = "lib/arm64-v8a/libpairipcore.so"


def find_stub(argv: list[str]) -> Path | None:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--patched-base", type=Path)
    parser.add_argument("--pairip-stub", type=Path)
    known, _ = parser.parse_known_args(argv)
    if known.pairip_stub:
        return known.pairip_stub
    if known.patched_base:
        candidate = known.patched_base.parent / "libpairipcore-stub.so"
        if candidate.is_file():
            return candidate
    return None


def main() -> None:
    spec = importlib.util.spec_from_file_location("pairip_pack", HERE / "pairip_pack.py")
    assert spec and spec.loader
    packer = importlib.util.module_from_spec(spec)
    sys.modules["pairip_pack"] = packer
    spec.loader.exec_module(packer)

    stub = find_stub(sys.argv[1:])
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

    packer.main()


if __name__ == "__main__":
    main()
