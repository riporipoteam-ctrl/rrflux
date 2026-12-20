#!/usr/bin/env python3
"""Disable PairIP licence/signature protection in the 2026 Rec Room phone base APK."""
from __future__ import annotations

import argparse
import re
import shutil
import subprocess
from pathlib import Path


def run(*args) -> None:
    print("+", " ".join(str(a) for a in args), flush=True)
    subprocess.run([str(a) for a in args], check=True)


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

    manifest = decoded / "AndroidManifest.xml"
    text = manifest.read_text(encoding="utf-8")
    old_name = 'android:name="com.pairip.application.Application"'
    if old_name not in text:
        raise SystemExit("PairIP Application entry not found in AndroidManifest.xml")
    text = text.replace(old_name, 'android:name="android.app.Application"')
    lines = text.splitlines(keepends=True)
    kept = [line for line in lines if "com.pairip.licensecheck." not in line]
    removed = len(lines) - len(kept)
    if removed < 2:
        raise SystemExit(f"expected to drop the pairip LicenseActivity and LicenseContentProvider entries, removed {removed}")
    manifest.write_text("".join(kept), encoding="utf-8")
    print(f"manifest: application -> android.app.Application, removed {removed} pairip licensecheck lines", flush=True)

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
