#!/usr/bin/env python3
"""Pack the PairIP-patched 2026 phone base APK into a re-signed split XAPK with the Flux Rec ARM64 hook.

libunity.so / libil2cpp.so link against libpairipcore.so, so PairIP's native integrity check
still runs. Zip entry CRC values of modified entries are restored to the original values in the
zip headers (same trick as bypass_libpairipcore crc32_patcher) so that check passes.
"""

from __future__ import annotations

import argparse
import binascii
import hashlib
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

try:
    import lief
except ImportError as exc:  # pragma: no cover - environment prerequisite
    raise SystemExit("Install the package dependency first: python -m pip install lief==0.17.3") from exc


ARM_LIB = "lib/arm64-v8a/libmain.so"
HOOK_LIB = "lib/arm64-v8a/libfluxrec_mobile.so"
BASE_NAME = "com.AgainstGravity.RecRoom.apk"


def run(*args: str) -> None:
    subprocess.run([str(a) for a in args], check=True)


def crc_scope(value: int | None):
    """Temporarily force zipfile's crc32 to return a constant value while writing one entry."""
    if value is None:
        return None
    original_binascii = binascii.crc32
    original_zipfile = getattr(zipfile, "crc32", None)
    constant = value & 0xFFFFFFFF

    def fake(data, crc=0):
        return constant

    binascii.crc32 = fake
    if original_zipfile is not None:
        zipfile.crc32 = fake

    def restore() -> None:
        binascii.crc32 = original_binascii
        if original_zipfile is not None:
            zipfile.crc32 = original_zipfile

    return restore


def original_crcs(apk: Path) -> dict[str, int]:
    with zipfile.ZipFile(apk, "r") as archive:
        return {item.filename: item.CRC for item in archive.infolist() if not item.is_dir()}


def write_entry(outgoing: zipfile.ZipFile, info: zipfile.ZipInfo, source, fake_crc: int | None) -> None:
    restore = crc_scope(fake_crc)
    try:
        with outgoing.open(info, "w") as dst:
            shutil.copyfileobj(source, dst, 1024 * 1024)
    finally:
        if restore is not None:
            restore()


def copy_zip_without_signatures(
    source: Path,
    target: Path,
    replacements: dict[str, Path],
    crc_overrides: dict[str, int] | None = None,
) -> None:
    """Copy entries without signatures; skip zipfile's read-time CRC check because apktool
    leaves a stale CRC in the header of rebuilt entries (resources.arsc)."""
    original_update_crc = getattr(zipfile.ZipExtFile, "_update_crc", None)
    if original_update_crc is not None:
        zipfile.ZipExtFile._update_crc = lambda self, newdata: None
    try:
        _copy_zip_without_signatures(source, target, replacements, crc_overrides)
    finally:
        if original_update_crc is not None:
            zipfile.ZipExtFile._update_crc = original_update_crc


def _copy_zip_without_signatures(
    source: Path,
    target: Path,
    replacements: dict[str, Path],
    crc_overrides: dict[str, int] | None = None,
) -> None:
    overrides = crc_overrides or {}
    try:
        with zipfile.ZipFile(source, "r") as incoming, zipfile.ZipFile(target, "w", allowZip64=False) as outgoing:
            seen: set[str] = set()
            for item in incoming.infolist():
                upper = item.filename.upper()
                if upper.startswith("META-INF/") and upper.endswith((".RSA", ".DSA", ".EC", ".SF", "MANIFEST.MF")):
                    continue
                if item.filename in seen:
                    raise SystemExit(f"Duplicate APK entry in {source.name}: {item.filename}")
                seen.add(item.filename)
                replacement = replacements.get(item.filename)
                info = zipfile.ZipInfo(item.filename, item.date_time)
                if replacement is not None or item.filename == "resources.arsc":
                    info.compress_type = zipfile.ZIP_STORED
                else:
                    info.compress_type = item.compress_type
                info.create_system = item.create_system
                info.external_attr = item.external_attr
                info.internal_attr = item.internal_attr
                info.file_size = item.file_size if replacement is None else replacement.stat().st_size
                if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise SystemExit(f"Unsupported APK compression in {source.name}: {item.filename}")
                if item.is_dir():
                    outgoing.writestr(info, b"")
                    continue
                fake = overrides.get(item.filename)
                entry = incoming.open(item, "r") if replacement is None else replacement.open("rb")
                try:
                    write_entry(outgoing, info, entry, fake)
                finally:
                    entry.close()

            for name, replacement in replacements.items():
                if name in seen:
                    continue
                info = zipfile.ZipInfo(name)
                info.compress_type = zipfile.ZIP_STORED
                info.external_attr = 0o755 << 16
                info.file_size = replacement.stat().st_size
                with replacement.open("rb") as src:
                    write_entry(outgoing, info, src, overrides.get(name))
    except zipfile.LargeZipFile as exc:
        raise SystemExit(f"Cannot write {source.name} with standard ZIP headers: {exc}") from exc


def has_entry(apk: Path, entry: str) -> bool:
    with zipfile.ZipFile(apk, "r") as archive:
        return entry in archive.namelist()


def ensure_keystore(keytool: Path, keystore: Path, password: str) -> None:
    if keystore.exists():
        return
    keystore.parent.mkdir(parents=True, exist_ok=True)
    run(
        keytool, "-genkeypair", "-keystore", str(keystore), "-alias", "fluxrec-mobile",
        "-keyalg", "RSA", "-keysize", "3072", "-validity", "10000",
        "-storepass", password, "-keypass", password,
        "-dname", "CN=Flux Rec Mobile, O=Ripo Team",
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--xapk", type=Path, required=True, help="Original 2026 phone XAPK")
    parser.add_argument("--patched-base", type=Path, required=True, help="Rebuilt base APK with PairIP disabled")
    parser.add_argument("--hook", type=Path, help="Compiled libfluxrec_mobile.so")
    parser.add_argument("--output", type=Path, required=True, help="Output Flux Rec XAPK")
    parser.add_argument("--build-tools", type=Path, required=True, help="Android SDK build-tools directory")
    parser.add_argument("--keystore", type=Path, required=True, help="Persistent signing keystore")
    parser.add_argument("--password", default="fluxrec-mobile", help="Keystore password")
    parser.add_argument("--keytool", type=Path, help="Path to keytool; defaults to PATH")
    args = parser.parse_args()

    source = args.xapk.resolve()
    output = args.output.resolve()
    patched_base = args.patched_base.resolve()
    hook = args.hook.resolve() if args.hook else None
    if not source.is_file() or not patched_base.is_file():
        raise SystemExit("The XAPK and patched base APK must both exist.")
    if hook is not None and not hook.is_file():
        raise SystemExit("The compiled hook library does not exist.")

    zipalign = args.build_tools / ("zipalign.exe" if sys.platform == "win32" else "zipalign")
    apksigner = args.build_tools / ("apksigner.bat" if sys.platform == "win32" else "apksigner")
    keytool = args.keytool or Path(shutil.which("keytool") or "")
    for tool, label in ((zipalign, "zipalign"), (apksigner, "apksigner"), (keytool, "keytool")):
        if not tool or not Path(tool).is_file():
            raise SystemExit(f"{label} was not found: {tool}")
    ensure_keystore(keytool, args.keystore, args.password)

    with tempfile.TemporaryDirectory(prefix="fluxrec-pairip-") as temporary:
        root = Path(temporary)
        split_dir = root / "splits"
        split_dir.mkdir()
        with zipfile.ZipFile(source, "r") as xapk:
            for item in xapk.infolist():
                if item.is_dir() or not item.filename.lower().endswith(".apk"):
                    continue
                destination = split_dir / Path(item.filename).name
                with xapk.open(item) as src, destination.open("xb") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)

        base_split = split_dir / BASE_NAME
        if not base_split.is_file():
            base_split = next((apk for apk in sorted(split_dir.glob("*.apk")) if has_entry(apk, "classes.dex")), None)
        if base_split is None:
            raise SystemExit("Could not find the base split APK inside the XAPK.")

        arm_split = next((apk for apk in sorted(split_dir.glob("*.apk")) if has_entry(apk, ARM_LIB)), None)
        if arm_split is None:
            raise SystemExit(f"No split contains {ARM_LIB}; an ARM64 IL2CPP Android build is required.")

        base_crcs = original_crcs(base_split)
        arm_crcs = original_crcs(arm_split)

        patched_main = None
        if hook is not None:
            native_dir = root / "native"
            native_dir.mkdir()
            original_main = native_dir / "libmain.so"
            patched_main = native_dir / "libmain.patched.so"
            with zipfile.ZipFile(arm_split, "r") as archive, archive.open(ARM_LIB) as src, original_main.open("wb") as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
            binary = lief.parse(str(original_main))
            if binary is None:
                raise SystemExit("LIEF could not parse libmain.so.")
            if "libfluxrec_mobile.so" not in list(binary.libraries):
                binary.add_library("libfluxrec_mobile.so")
            binary.write(str(patched_main))

        signed_dir = root / "signed"
        signed_dir.mkdir()
        for apk in sorted(split_dir.glob("*.apk")):
            unsigned = root / f"{apk.stem}.unsigned.apk"
            aligned = root / f"{apk.stem}.aligned.apk"
            signed = signed_dir / apk.name
            if apk == base_split:
                copy_zip_without_signatures(patched_base, unsigned, {}, base_crcs)
            elif apk == arm_split and patched_main is not None:
                copy_zip_without_signatures(apk, unsigned, {ARM_LIB: patched_main, HOOK_LIB: hook}, arm_crcs)
            else:
                copy_zip_without_signatures(apk, unsigned, {})
            run(zipalign, "-P", "16", "-f", "4", unsigned, aligned)
            run(
                apksigner, "sign", "--ks", str(args.keystore), "--ks-key-alias", "fluxrec-mobile",
                "--ks-pass", f"pass:{args.password}", "--key-pass", f"pass:{args.password}",
                "--v1-signing-enabled", "false",
                "--v2-signing-enabled", "true", "--v3-signing-enabled", "true",
                "--min-sdk-version", "24",
                "--out", str(signed), str(aligned),
            )
            run(apksigner, "verify", "--verbose", "--min-sdk-version", "24", signed)
            run(zipalign, "-c", "-P", "16", "4", signed)

        output.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as bundle:
            with zipfile.ZipFile(source, "r") as original:
                for item in original.infolist():
                    if item.is_dir() or item.filename.lower().endswith(".apk"):
                        continue
                    info = zipfile.ZipInfo(item.filename, item.date_time)
                    info.compress_type = item.compress_type
                    info.external_attr = item.external_attr
                    with original.open(item) as src, bundle.open(info, "w") as dst:
                        shutil.copyfileobj(src, dst, 1024 * 1024)
            for apk in sorted(signed_dir.glob("*.apk")):
                bundle.write(apk, apk.name)

    hasher = hashlib.sha256()
    with output.open("rb") as packaged:
        while chunk := packaged.read(8 * 1024 * 1024):
            hasher.update(chunk)
    digest = hasher.hexdigest()
    output.with_suffix(output.suffix + ".sha256").write_text(f"{digest}  {output.name}\n", encoding="ascii")
    print(f"Flux Rec Android (PairIP patched): {output}")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    main()
