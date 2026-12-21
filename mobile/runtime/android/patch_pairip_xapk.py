#!/usr/bin/env python3
"""Wrapper around pairip_pack.py: PairIP is stubbed out, the app's real
Application class is restored in the manifest and some diagnostics about the
PairIP payload are written next to the other patch logs.

patch_pairip.py writes the stub to <work>/libpairipcore-stub.so next to the
patched base APK; the original packer copies the ARM split straight from the
XAPK, so the stub has to be injected here while repacking. The apktool-decoded
tree from patch_pairip.py is still around next to the patched base APK, so the
StartupLauncher smali is made a no-op, the manifest switched back to the real
Application class and the base APK rebuilt before packing.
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


def dump_diagnostics(decoded: Path, work: Path) -> None:
    diag = work.parent / "diag" / "phone" / "patch"
    lines: list[str] = []
    try:
        manifest = decoded / "AndroidManifest.xml"
        if manifest.is_file():
            text = manifest.read_text(encoding="utf-8", errors="replace")
            for m in re.finditer(r"<application[^>]*", text):
                lines.append("manifest application tag: " + m.group(0)[:1200])
            for m in re.finditer(r"[^\n]*com\.pairip[^\n]*", text):
                lines.append("manifest pairip line: " + m.group(0).strip()[:300])
        for smali in sorted(decoded.glob("smali*")):
            pkg = smali / "com/pairip"
            if not pkg.is_dir():
                continue
            files = sorted(pkg.rglob("*.smali"))
            lines.append(f"pairip classes in {smali.name}: {len(files)}")
            for f in files:
                lines.append(f"  {f.relative_to(decoded)} ({f.stat().st_size} bytes)")
            for name in ("VMRunner.smali", "StartupLauncher.smali", "application/Application.smali", "SignatureCheck.smali", "licensecheck/LicenseClient.smali"):
                src = pkg / name
                if src.is_file():
                    (diag / ("dump-" + name.replace("/", "_")).replace("_", "_")).write_text(src.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")
        refs: list[str] = []
        for smali in sorted(decoded.glob("smali*")):
            for f in smali.rglob("*.smali"):
                try:
                    text = f.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                vm = text.count("VMRunner")
                st = text.count("StartupLauncher")
                pc = text.count("pairipcore")
                if vm or st or pc:
                    refs.append(f"  {f.relative_to(decoded)} vm={vm} startup={st} pairipcore={pc}")
        lines.append(f"classes referencing PairIP runtime: {len(refs)}")
        lines.extend(refs[:150])
        assets = decoded / "assets"
        if assets.is_dir():
            for path in sorted(assets.rglob("*")):
                if not path.is_file():
                    continue
                size = path.stat().st_size
                rel = path.relative_to(assets)
                with path.open("rb") as fh:
                    data = fh.read(min(size, 64 * 1024 * 1024))
                head = data[:8]
                marker = ""
                if head.startswith(b"\x00IAP\x02"):
                    marker = " IAP2"
                elif head.startswith(b"\x00IAP"):
                    marker = " IAP?"
                lines.append(f"asset {rel} size={size} head={head.hex()}{marker}")
                if marker:
                    pos = data.find(b"dex\n")
                    if pos >= 0 and pos + 112 <= len(data):
                        version = data[pos + 4 : pos + 7].decode("ascii", "replace")
                        fsize = int.from_bytes(data[pos + 32 : pos + 36], "little")
                        hsize = int.from_bytes(data[pos + 36 : pos + 40], "little")
                        endian = int.from_bytes(data[pos + 40 : pos + 44], "little")
                        lines.append(f"  embedded dex at {pos}: version={version} file_size={fsize} header_size={hsize:#x} endian={endian:#x}")
                        if 0 < fsize and pos + fsize <= len(data) and endian == 0x12345678 and fsize < 90_000_000:
                            target = diag / ("recovered-" + re.sub(r"[^A-Za-z0-9_.-]", "_", str(rel)) + ".dex")
                            target.write_bytes(data[pos : pos + fsize])
                            lines.append(f"  saved {target.name}")
                    else:
                        lines.append("  no dex magic in first 64MB")
                    for probe in (b"VMRunner", b"executeVM", b"dex\n"):
                        lines.append(f"  offset {probe!r}: {data.find(probe)}")
    except Exception as exc:  # diagnostics must never break the build
        lines.append(f"diagnostics failed: {exc!r}")
    diag.mkdir(parents=True, exist_ok=True)
    (diag / "pairip-diag.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("pairip-diag:\n" + "\n".join(lines[:120]), flush=True)


def fix_manifest_application(decoded: Path) -> None:
    manifest = decoded / "AndroidManifest.xml"
    if not manifest.is_file():
        return
    text = manifest.read_text(encoding="utf-8", errors="replace")
    current = 'android:name="android.app.Application"'
    if current not in text:
        print("app class: manifest application is not android.app.Application; leaving", flush=True)
        return
    super_name = None
    for smali in sorted(decoded.glob("smali*")):
        app = smali / "com/pairip/application/Application.smali"
        if app.is_file():
            m = re.search(r"^\.super L([^;]+);", app.read_text(encoding="utf-8", errors="replace"), re.M)
            if m:
                super_name = m.group(1)
            break
    if not super_name:
        print("app class: pairip Application smali/super not found", flush=True)
        return
    if super_name in ("android/app/Application", "java/lang/Object"):
        print(f"app class: pairip Application super is {super_name}; keeping android.app.Application", flush=True)
        return
    dotted = super_name.replace("/", ".")
    text = text.replace(current, f'android:name="{dotted}"')
    manifest.write_text(text, encoding="utf-8")
    print(f"app class: manifest application -> {dotted}", flush=True)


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
        work = options.patched_base.parent
        decoded = work / "decoded"
        dump_diagnostics(decoded, work)
        try:
            import pairip_probe

            pairip_probe.run(decoded, work, Path.cwd())
        except Exception as exc:
            print(f"pairip_probe failed: {exc!r}", flush=True)
        fix_manifest_application(decoded)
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
