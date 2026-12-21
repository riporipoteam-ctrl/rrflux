#!/usr/bin/env python3
"""PairIP native crash diagnostics around known crash PCs."""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path


def llvm_tool(name: str) -> str | None:
    home = os.environ.get("ANDROID_HOME", "")
    if home:
        cand = Path(home) / "ndk" / "27.2.12479018" / "toolchains" / "llvm" / "prebuilt" / "linux-x86_64" / "bin" / name
        if cand.is_file():
            return str(cand)
        for p in sorted(Path(home).glob("ndk/*/toolchains/llvm/prebuilt/linux-x86_64/bin/" + name)):
            return str(p)
    return shutil.which(name)


def extract_pairipcore(splits: Path, out: Path) -> str | None:
    for apk in sorted(splits.glob("*.apk")):
        try:
            with zipfile.ZipFile(apk) as zf:
                names = [n for n in zf.namelist() if n.endswith("/libpairipcore.so")]
                if not names:
                    continue
                with zf.open(names[0]) as src, out.open("wb") as dst:
                    while True:
                        chunk = src.read(8 * 1024 * 1024)
                        if not chunk:
                            break
                        dst.write(chunk)
                return f"{apk.name}:{names[0]}"
        except zipfile.BadZipFile:
            continue
    return None


def dump_disasm(lib: Path, objdump: str | None, lo: int, hi: int) -> str:
    if not objdump:
        return "objdump unavailable"
    proc = subprocess.run(
        [objdump, "-d", f"--start-address={lo:#x}", f"--stop-address={hi:#x}", str(lib)],
        capture_output=True,
        text=True,
        errors="replace",
        timeout=120,
    )
    return (proc.stdout + proc.stderr)[:60000]


def dump_smali(decoded: Path, out_dir: Path, names: list[str]) -> None:
    for name in names:
        src = decoded / "AndroidManifest.xml" if name == "AndroidManifest.xml" else None
        if src is None:
            for smali in sorted(decoded.glob("smali*")):
                cand = smali / name
                if cand.is_file():
                    src = cand
                    break
        if src is not None and src.is_file():
            target = out_dir / ("dump-" + name.replace("/", "_"))
            target.write_text(src.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")
            print(f"dumped {target} ({target.stat().st_size} bytes)", flush=True)


def run(decoded: Path, work: Path, repo: Path) -> None:
    out_dir = repo / "diag" / "phone" / "patch" / "analysis"
    out_dir.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    objdump = llvm_tool("llvm-objdump")
    splits = repo / "xapk-splits"
    with tempfile.TemporaryDirectory(prefix="pairip-crash-probe-") as tmp:
        lib = Path(tmp) / "libpairipcore.so"
        entry = extract_pairipcore(splits, lib)
        lines.append(f"libpairipcore: {entry} size={lib.stat().st_size if lib.is_file() else 0}")
        lines.append("objdump=" + str(objdump))
        windows = [
            ("crash_pc_0x789bc", 0x78840, 0x78c40),
            ("caller_0x36d34", 0x36c40, 0x36f40),
            ("jni_onload_0x756ac", 0x756ac, 0x75c00),
            ("executeprogram_0x5a460", 0x5a460, 0x5a700),
            ("text_tail_0x78500", 0x78500, 0x79260),
        ]
        for label, lo, hi in windows:
            lines.append(f"\n== {label} ({lo:#x}..{hi:#x}) ==")
            lines.append(dump_disasm(lib, objdump, lo, hi) if lib.is_file() else "lib missing")
    (out_dir / "crash-789bc.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("crash probe: wrote analysis/crash-789bc.txt lines=%d" % len(lines), flush=True)
    names = [
        "AndroidManifest.xml",
        "com/pairip/licensecheck/LicenseClient.smali",
        "com/pairip/licensecheck/LicenseActivity.smali",
        "com/pairip/licensecheck/LicenseResponseHelper.smali",
        "com/pairip/InitContextProvider.smali",
        "com/pairip/Utils.smali",
        "com/pairip/VMRunner$1.smali",
        "com/pairip/SignatureCheck.smali",
        "com/pairip/StartupLauncher.smali",
    ]
    dump_smali(decoded, out_dir, names)
