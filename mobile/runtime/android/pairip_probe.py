#!/usr/bin/env python3
"""Extra PairIP diagnostics for the base APK (writes into diag/phone/patch)."""
from __future__ import annotations

import io
import os
import re
import subprocess
import zipfile
from pathlib import Path

DUMP_FILES = (
    "com/google/firebase/installations/FirebaseInstallationsRegistrar.smali",
    "com/google/firebase/platforminfo/LibraryVersionComponent.smali",
    "com/google/firebase/platforminfo/LibraryVersion.smali",
    "com/google/firebase/platforminfo/AutoValue_LibraryVersion.smali",
    "com/google/firebase/installations/BuildConfig.smali",
    "com/pairip/VmDecryptor.smali",
    "com/pairip/InitContextProvider.smali",
    "com/pairip/Utils.smali",
    "androidx/core/content/res/xCK/ZyfWrxBL.smali",
)
HOLDER_PROBE = "ZyfWrxBL"


def dump_smali(decoded: Path, diag: Path, lines: list[str]) -> None:
    for rel in DUMP_FILES:
        for smali in sorted(decoded.glob("smali*")):
            src = smali / rel
            if src.is_file():
                target = diag / ("dump-" + rel.rsplit("/", 1)[-1])
                target.write_text(src.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")
                lines.append(f"dumped {rel} from {smali.name}")
                break


def scan_readonly_static_strings(decoded: Path, lines: list[str]) -> None:
    total = 0
    classes = []
    for smali in sorted(decoded.glob("smali*")):
        for f in smali.rglob("*.smali"):
            text = f.read_text(encoding="utf-8", errors="replace")
            if "Ljava/lang/String;" not in text:
                continue
            names = []
            for m in re.finditer(r"^\.field [^\n]*static[^\n]*Ljava/lang/String;[^\n]*$", text, re.M):
                decl = m.group(0)
                nm = re.search(r"\s([A-Za-z0-9_$]+):Ljava/lang/String;", decl)
                if not nm:
                    continue
                name = nm.group(1)
                if "= null" not in decl and " = " in decl:
                    continue
                if re.search(r"sput-object[^\n]*->" + re.escape(name) + r":Ljava/lang/String;", text):
                    continue
                names.append(name)
            if names:
                total += len(names)
                classes.append(f"  {f.relative_to(decoded)}: {', '.join(names[:8])}")
    lines.append(f"static String fields declared null and never written: {total} in {len(classes)} classes")
    lines.extend(classes[:120])


def investigate_holders(decoded: Path, diag: Path, lines: list[str]) -> None:
    hits = 0
    for smali in sorted(decoded.glob("smali*")):
        for f in smali.rglob("*.smali"):
            text = f.read_text(encoding="utf-8", errors="replace")
            if HOLDER_PROBE not in text:
                continue
            hits += 1
            matched = [ln.strip()[:240] for ln in text.splitlines() if HOLDER_PROBE in ln]
            lines.append(f"refs to {HOLDER_PROBE} in {f.relative_to(decoded)} ({len(matched)}): " + " | ".join(matched[:8]))
            if hits >= 40:
                break
        if hits >= 40:
            break
    lines.append(f"files referencing {HOLDER_PROBE}: {hits}")


def dump_crash_disasm(work: Path, diag: Path, lines: list[str]) -> None:
    xapk = os.environ.get("XAPK", "")
    if not xapk or not Path(xapk).is_file():
        lines.append("disasm: XAPK env missing")
        return
    core = work / "libpairipcore.orig.so"
    try:
        with zipfile.ZipFile(xapk) as xz:
            for item in xz.infolist():
                if not item.filename.lower().endswith(".apk"):
                    continue
                with zipfile.ZipFile(io.BytesIO(xz.read(item))) as inner:
                    for name in inner.namelist():
                        if name.endswith("libpairipcore.so"):
                            core.write_bytes(inner.read(name))
                            break
                if core.is_file():
                    break
    except Exception as exc:
        lines.append(f"disasm: failed to extract libpairipcore: {exc!r}")
        return
    if not core.is_file():
        lines.append("disasm: libpairipcore.so not found in xapk")
        return
    ndk_bin = Path(os.environ.get("ANDROID_HOME", "")) / "ndk" / "27.2.12479018" / "toolchains" / "llvm" / "prebuilt" / "linux-x86_64" / "bin"
    objdump = ndk_bin / "llvm-objdump"
    if objdump.is_file():
        res = subprocess.run([str(objdump), "-d", "--start-address=0x5d700", "--stop-address=0x5d800", str(core)], capture_output=True, text=True)
        (diag / "libpairipcore-0x5d784.txt").write_text(res.stdout, encoding="utf-8")
        lines.append(f"disasm around 0x5d784 saved ({len(res.stdout)} chars)")
    core.unlink(missing_ok=True)


def run(decoded: Path, work: Path, repo: Path) -> None:
    diag = repo / "diag" / "phone" / "patch"
    diag.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    try:
        dump_smali(decoded, diag, lines)
        investigate_holders(decoded, diag, lines)
        scan_readonly_static_strings(decoded, lines)
        dump_crash_disasm(work, diag, lines)
    except Exception as exc:
        lines.append(f"probe error: {exc!r}")
    (diag / "pairip-probe.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("pairip-probe:\n" + "\n".join(lines[:80]), flush=True)
