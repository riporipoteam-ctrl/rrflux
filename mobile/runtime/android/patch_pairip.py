#!/usr/bin/env python3
"""Disable PairIP licence/signature protection in the 2026 Rec Room phone base APK."""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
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


def build_pairip_stub(work: Path) -> Path:
    clang = Path(find_tool("clang")).parent / "aarch64-linux-android24-clang"
    if not clang.exists():
        clang = Path(find_tool("clang"))
    source = Path(__file__).with_name("pairip_stub.c")
    output = work / "libpairipcore-stub.so"
    run(clang, "-shared", "-fPIC", "-O2", "-o", output, source)
    print(f"built libpairipcore stub: {output} ({output.stat().st_size} bytes)", flush=True)
    return output


def replace_libpairipcore(apk_dir: Path, stub: Path) -> None:
    stub_bytes = stub.read_bytes()
    for apk in sorted(apk_dir.glob("*.apk")):
        with zipfile.ZipFile(apk, "r") as z:
            targets = [n for n in z.namelist() if n.endswith("/libpairipcore.so")]
        if not targets:
            continue
        tmp = apk.with_name(apk.name + ".tmp")
        with zipfile.ZipFile(apk, "r") as zin, zipfile.ZipFile(tmp, "w", allowZip64=True) as zout:
            for item in zin.infolist():
                data = stub_bytes if item.filename in targets else zin.read(item)
                info = zipfile.ZipInfo(item.filename, item.date_time)
                info.compress_type = item.compress_type
                info.create_system = item.create_system
                info.external_attr = item.external_attr
                info.internal_attr = item.internal_attr
                zout.writestr(info, data)
        tmp.replace(apk)
        print(f"replaced libpairipcore.so with stub in {apk.name}", flush=True)


def initialize_string_vaults(decoded: Path) -> None:
    """PairIP's startup VM program normally fills the static String fields of the
    field-only 'vault' classes. With libpairipcore stubbed that never runs, so every
    such field stays null and the first reader crashes (e.g. FirebaseInitProvider
    NPE 'Null libraryName'). Give each one a non-null placeholder (its own name)."""
    total = 0
    classes = 0
    names: list[str] = []
    for smali in sorted(decoded.glob("smali*")):
        for path in sorted(smali.rglob("*.smali")):
            text = path.read_text(encoding="utf-8", errors="replace")
            if ".method " in text:
                continue
            out: list[str] = []
            updated = 0
            for raw in text.splitlines(keepends=True):
                line = raw.rstrip("\r\n")
                if (
                    line.startswith(".field ")
                    and " static " in line
                    and line.endswith(":Ljava/lang/String;")
                    and " = " not in line
                ):
                    name = line.rsplit(" ", 1)[-1].split(":", 1)[0]
                    out.append(line + ' = "' + name + '"' + "\n")
                    updated += 1
                    continue
                out.append(raw)
            if updated:
                path.write_text("".join(out), encoding="utf-8")
                total += updated
                classes += 1
                names.append(f"{path.relative_to(decoded)} fields={updated}")
    diag = decoded.parent.parent / "diag" / "phone" / "patch"
    try:
        diag.mkdir(parents=True, exist_ok=True)
        (diag / "vault-init.txt").write_text(
            f"initialized vault fields: {total} in {classes} classes\n" + "\n".join(names) + "\n",
            encoding="utf-8",
        )
    except Exception as exc:
        print(f"vault-init log write failed: {exc!r}", flush=True)
    print(f"vault-init: set {total} static String fields to placeholders in {classes} classes", flush=True)


def strip_workmanager_auto_init(decoded: Path) -> None:
    """Drop androidx.startup's WorkManagerInitializer meta-data so WorkManager does
    not auto-start; its Room column names come from the PairIP string vault that we
    had to replace with placeholder strings."""
    manifest = decoded / "AndroidManifest.xml"
    text = manifest.read_text(encoding="utf-8")
    new_text, count = re.subn(
        r'<meta-data\b[^>]*android:name="androidx\.work\.WorkManagerInitializer"[^>]*/>\s*',
        "",
        text,
        flags=re.S,
    )
    diag = decoded.parent.parent / "diag" / "phone" / "patch"
    try:
        diag.mkdir(parents=True, exist_ok=True)
        hits = [
            line
            for line in text.splitlines()
            if "startup" in line.lower() or "workmanager" in line.lower()
        ]
        (diag / "manifest-startup.txt").write_text("\n".join(hits) + "\n", encoding="utf-8")
    except Exception as exc:
        print(f"manifest startup log write failed: {exc!r}", flush=True)
    if count:
        manifest.write_text(new_text, encoding="utf-8")
        print(f"manifest: removed {count} WorkManagerInitializer meta-data entries", flush=True)
    else:
        print("manifest: WorkManagerInitializer meta-data not found", flush=True)


def patch_get_identifier_types(decoded: Path) -> None:
    """UnityPlayer passes a PairIP vault field as the defType argument of
    Resources.getIdentifier(name, type, package). With a placeholder there the
    lookup returns 0 and getString(0) throws Resources$NotFoundException, so
    replace that vault sget with the literal type when it feeds getIdentifier."""
    sget_re = re.compile(
        r"^(\s*)sget-object\s+(v\d+|p\d+),\s+L[^;]+;->[^:]+:Ljava/lang/String;\s*$"
    )
    inv_re = re.compile(
        r"Resources;->getIdentifier\(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;\)I"
    )
    total = 0
    affected = 0
    for smali in sorted(decoded.glob("smali*")):
        for path in sorted(smali.rglob("*.smali")):
            text = path.read_text(encoding="utf-8", errors="replace")
            if "getIdentifier" not in text:
                continue
            lines = text.splitlines(keepends=True)
            changed = 0
            for i, raw in enumerate(lines):
                m = sget_re.match(raw.rstrip("\r\n"))
                if not m:
                    continue
                indent, reg = m.group(1), m.group(2)
                for j in range(i + 1, min(i + 4, len(lines))):
                    nxt = lines[j].strip()
                    if not nxt or nxt.startswith("#"):
                        continue
                    if nxt.startswith("invoke-") and inv_re.search(nxt):
                        m2 = re.search(r"\{(.+?)\}", nxt)
                        if m2:
                            args = [a.strip() for a in m2.group(1).split(",")]
                            if len(args) >= 4 and args[2] == reg:
                                lines[i] = f'{indent}const-string {reg}, "string"\n'
                                changed += 1
                    break
            if changed:
                path.write_text("".join(lines), encoding="utf-8")
                total += changed
                affected += 1
    print(f'smali: hardcoded getIdentifier type to "string" at {total} sites in {affected} files', flush=True)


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

    stub = build_pairip_stub(args.work)
    replace_libpairipcore(args.base_apk.parent, stub)

    # Replace PairIP's Application entry and drop its licence components so the
    # app starts even after libpairipcore.so is replaced by our stub.
    manifest = decoded / "AndroidManifest.xml"
    text = manifest.read_text(encoding="utf-8")
    old_name = 'android:name="com.pairip.application.Application"'
    if old_name in text:
        text = text.replace(old_name, 'android:name="android.app.Application"')
        lines = text.splitlines(keepends=True)
        kept = [line for line in lines if "com.pairip.licensecheck." not in line]
        removed = len(lines) - len(kept)
        manifest.write_text("".join(kept), encoding="utf-8")
        print(f"manifest: application -> android.app.Application, removed {removed} pairip licensecheck lines", flush=True)
    else:
        print("manifest: PairIP Application entry not present; skipped", flush=True)

    strip_workmanager_auto_init(decoded)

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

    initialize_string_vaults(decoded)
    patch_get_identifier_types(decoded)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.out.exists():
        args.out.unlink()
    run(args.java, "-jar", args.apktool, "b", decoded, "-o", args.out)
    print(f"rebuilt base APK: {args.out} ({args.out.stat().st_size} bytes)", flush=True)


if __name__ == "__main__":
    main()
