#!/usr/bin/env python3
"""PairIP native crash diagnostics around known crash PCs."""
from __future__ import annotations

import os
import re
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


def disable_startup_launcher(decoded: Path) -> None:
    """Stop the PairIP startup VM program (5lpwtySzcIOj4MQQ) from running in
    Application.<clinit>: it crashes inside libpairipcore's interpreter on the
    re-signed APK. The real libpairipcore.so and PairIP Application class stay,
    so libunity's DT_INIT can still call ExecuteProgram(BxlUIMGHW9mOwfxZ)."""
    replaced = 0
    for smali in sorted(decoded.glob("smali*")):
        cand = smali / "com/pairip/StartupLauncher.smali"
        if not cand.is_file():
            continue
        text = cand.read_text(encoding="utf-8")
        pattern = re.compile(
            r"\.method public static declared-synchronized launch\(\)V\n.*?\n\.end method",
            re.S,
        )
        body = ".method public static declared-synchronized launch()V\n    .locals 0\n\n    return-void\n.end method"
        new_text, count = pattern.subn(lambda _m: body, text, count=1)
        if count == 1:
            cand.write_text(new_text, encoding="utf-8")
            replaced += 1
            print("startup-launcher: launch() -> no-op (skip PairIP startup VM)", flush=True)
        else:
            print("startup-launcher: launch() signature not found", flush=True)
        break
    if replaced == 0:
        print("startup-launcher: not found, nothing patched", flush=True)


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
            ("crash_pc_0x504ec", 0x50380, 0x50680),
            ("caller_0x4e43c", 0x4e2c0, 0x4e600),
            ("crash_pc_0x789bc", 0x78840, 0x78c40),
            ("caller_0x36d34", 0x36c40, 0x36f40),
            ("executeprogram_0x5a460", 0x5a460, 0x5a700),
        ]
        for label, lo, hi in windows:
            lines.append(f"\n== {label} ({lo:#x}..{hi:#x}) ==")
            lines.append(dump_disasm(lib, objdump, lo, hi) if lib.is_file() else "lib missing")
        (out_dir / "crash-504ec.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        print("crash probe: wrote analysis/crash-504ec.txt lines=%d" % len(lines), flush=True)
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
    disable_startup_launcher(decoded)
