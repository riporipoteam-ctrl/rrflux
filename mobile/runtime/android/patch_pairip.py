#!/usr/bin/env python3
"""Disable PairIP licence/signature protection in the 2026 Rec Room phone base APK."""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path


def run(*args) -> None:
    print("+", " ".join(str(a) for a in args), flush=True)
    subprocess.run([str(a) for a in args], check=True)


def find_tool(name: str) -> str:
    ndk = Path(os.environ.get("ANDROID_HOME", "")) / "ndk" / "27.2.12479018" / "toolchains" / "llvm" / "prebuilt" / "linux-x86_64" / "bin" / name
    if ndk.exists():
        return str(ndk)
    found = shutil.which(name)
    if found:
        return found
    raise SystemExit(f"tool not found: {name}")


def capture(args: list[str], out: Path) -> None:
    try:
        proc = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        out.write_text(proc.stdout, encoding="utf-8")
    except Exception as exc:  # analysis must never break the build
        out.write_text(f"failed: {exc}\n", encoding="utf-8")


def capture_matches(args: list[str], out: Path, patterns: tuple[str, ...], limit: int = 400) -> None:
    hits: list[str] = []
    try:
        proc = subprocess.Popen(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        assert proc.stdout is not None
        for line in proc.stdout:
            low = line.lower()
            if any(p.lower() in low for p in patterns):
                hits.append(line.rstrip("\n"))
        proc.wait()
    except Exception as exc:
        hits.append(f"failed: {exc}")
    out.write_text("\n".join(hits[:limit]) + "\n", encoding="utf-8")


def analyze_native(apk_dir: Path, work: Path) -> None:
    """Dump enough about libpairipcore / libunity to plan the native bypass."""
    out = work.parent / "diag" / "phone" / "patch" / "analysis"
    out.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="pairip-native-"))
    extracted = []
    for apk in sorted(apk_dir.glob("*.apk")):
        try:
            with zipfile.ZipFile(apk) as z:
                for name in z.namelist():
                    base = name.rsplit("/", 1)[-1]
                    if base in ("libpairipcore.so", "libunity.so", "libil2cpp.so"):
                        dest = tmp / base
                        dest.write_bytes(z.read(name))
                        extracted.append(f"{apk.name}:{name} -> {dest.name} ({dest.stat().st_size} bytes)")
        except Exception as exc:
            extracted.append(f"{apk.name}: error {exc}")
    print("native analysis extracted: " + ("; ".join(extracted) or "none"), flush=True)
    (out / "extracted.txt").write_text("\n".join(extracted) + "\n", encoding="utf-8")
    core = tmp / "libpairipcore.so"
    if not core.exists():
        return
    readelf = find_tool("llvm-readelf")
    objdump = find_tool("llvm-objdump")
    nm = find_tool("llvm-nm")

    capture([readelf, "-Ws", str(core)], out / "libpairipcore.syms.txt")
    capture([readelf, "-d", str(core)], out / "libpairipcore.dynamic.txt")
    capture([nm, "-D", str(core)], out / "libpairipcore.nm.txt")
    capture([objdump, "-h", str(core)], out / "libpairipcore.sections.txt")
    capture([objdump, "-d", "--start-address=0x36680", "--stop-address=0x367c0", str(core)], out / "libpairipcore-0x36734.txt")

    for lib in ("libunity.so",):
        path = tmp / lib
        if not path.exists():
            continue
        capture([readelf, "-d", str(path)], out / f"{lib}.dynamic.txt")
        capture_matches([readelf, "-r", str(path)], out / f"{lib}.pairip-links.txt", ("pairip", "ExecuteProgram", "JNI_OnLoad"))

    # Find the symbol containing the crash pc and list interesting strings.
    syms = (out / "libpairipcore.syms.txt").read_text(encoding="utf-8", errors="replace")
    near = []
    for line in syms.splitlines():
        cols = line.split()
        if len(cols) >= 8 and cols[0].endswith(":"):
            try:
                val = int(cols[1], 16)
                size = int(cols[2])
            except ValueError:
                continue
            if val <= 0x36734 < val + max(size, 1):
                near.append(line)
    print("native analysis symbols covering 0x36734:", near or "none", flush=True)

    raw = core.read_bytes()
    strings = []
    for m in re.finditer(rb"[ -~]{5,}", raw):
        text = m.group().decode("ascii", "replace")
        if re.search(r"sign|tamper|integrity|licen|play|pairip|fatal|crash|debug|frida|root|emul|hook", text, re.I):
            strings.append(f"{m.start():x} {text}")
    (out / "libpairipcore.interesting-strings.txt").write_text("\n".join(strings[:250]) + "\n", encoding="utf-8")

    for name in ("libpairipcore-0x36734.txt", "libunity.pairip-links.txt", "libpairipcore.nm.txt"):
        path = out / name
        if path.exists():
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
            print(f"--- {name} ({len(lines)} lines) ---", flush=True)
            print("\n".join(lines[:160]), flush=True)
    shutil.rmtree(tmp, ignore_errors=True)


def replace_method(text: str, signature: str, body: str) -> str:
    pattern = re.compile(r"\.method [^\n]*" + re.escape(signature) + r"\n.*?\n\.end method", re.S)
    new_text, count = pattern.subn(lambda _m: body, text, count=1)
    if count != 1:
        raise SystemExit(f"method not found or ambiguous: {signature} ({count} matches)")
    return new_text


def find_smali_dir(decoded: Path, package: str) -> Path:
    for candidate in sorted(decoded.glob("smali*")):
        if candidate.is_dir() and (candidate / package).is_dir():
            return candidate
    raise SystemExit(f"smali package directory not found: {package}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-apk", required=True, type=Path)
    parser.add_argument("--apktool", required=True, type=Path)
    parser.add_argument("--work", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--java", default=shutil.which("java") or "java")
    args = parser.parse_args()

    decoded = args.work / "decoded"
    if decoded.exists():
        shutil.rmtree(decoded)
    args.work.mkdir(parents=True, exist_ok=True)
    run(args.java, "-jar", args.apktool, "d", "-f", "-o", decoded, args.base_apk)

    analyze_native(args.base_apk.parent, args.work)

    # Keep the original manifest (PairIP Application stays in place) and only
    # neutralise the Java-level signature/licence checks, so PairIP's own
    # startup path still runs before Unity loads.
    smali = find_smali_dir(decoded, "com/pairip")

    signature = smali / "com/pairip/SignatureCheck.smali"
    text = signature.read_text(encoding="utf-8")
    text = replace_method(
        text,
        "verifyIntegrity(Landroid/content/Context;)V",
        ".method public static verifyIntegrity(Landroid/content/Context;)V\n    .locals 0\n\n    return-void\n.end method",
    )
    text = replace_method(
        text,
        "verifySignatureMatches(Ljava/lang/String;)Z",
        ".method public static verifySignatureMatches(Ljava/lang/String;)Z\n    .locals 1\n\n    const/4 v0, 0x1\n\n    return v0\n.end method",
    )
    signature.write_text(text, encoding="utf-8")
    print("smali: SignatureCheck.verifyIntegrity -> no-op, verifySignatureMatches -> true", flush=True)

    client = smali / "com/pairip/licensecheck/LicenseClient.smali"
    text = client.read_text(encoding="utf-8")
    text = replace_method(
        text,
        "initializeLicenseCheck()V",
        ".method public initializeLicenseCheck()V\n    .locals 1\n\n    sget-object v0, Lcom/pairip/licensecheck/LicenseClient$LicenseCheckState;->FULL_CHECK_OK:Lcom/pairip/licensecheck/LicenseClient$LicenseCheckState;\n\n    sput-object v0, Lcom/pairip/licensecheck/LicenseClient;->licenseCheckState:Lcom/pairip/licensecheck/LicenseClient$LicenseCheckState;\n\n    return-void\n.end method",
    )
    client.write_text(text, encoding="utf-8")
    print("smali: LicenseClient.initializeLicenseCheck -> set FULL_CHECK_OK and return", flush=True)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.out.exists():
        args.out.unlink()
    run(args.java, "-jar", args.apktool, "b", decoded, "-o", args.out)
    print(f"rebuilt base APK: {args.out} ({args.out.stat().st_size} bytes)", flush=True)


if __name__ == "__main__":
    main()
