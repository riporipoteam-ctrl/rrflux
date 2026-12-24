"""Patch the Winter Wonderland (snow UI) login logo with the blue snow Flux Rec logo.

Usage (Windows CI, see .github/workflows/apply-fluxrec-winter-logo.yml):
    python apply_fluxrec_winter_logo.py [--dry-run] [--preview-dir DIR] [--scale F]

The snow UI swaps the login logo for Texture2D
RecRoomLogo_WinterWonderland_Sprite, which lives in its own Addressables
bundle and so bypasses the normal Flux Rec logo patch. This tool:

1. scans the cached 2026 client zip for the StandaloneWindows64 bundle that
   contains that Texture2D (exactly one; anything else fails loudly with the
   candidate logo/winter texture names it did find),
2. refuses bundles another installer step already owns (normal logo, tiling,
   Watch settings, shared UI) so two whole-bundle replacements never fight,
3. replaces only that texture with the blue snow logo
   (assets/fluxrec-winter-logo.png.b64), fitted into the original texture's
   alpha bounding box, and verifies every other object is byte-identical,
4. gzips the patched bundle to assets/2026-fluxrec-winter-logo.bundle.gz
   (embedded by the installer with include_bytes!, like the normal logo
   bundle) and rewrites the three WINTER_LOGO_* const declarations in
   src/main.rs (bundle filename, patched md5/size), asserting each is
   replaced exactly once.

--dry-run does steps 1-3 and reports bundle name/sizes/texture info without
touching main.rs. Requires UnityPy, etcpak, Pillow (CI installs them); the
placeholder-filling logic itself has no third-party imports so it can be
unit-tested anywhere.
"""
import argparse
import base64
import gzip
import hashlib
import re
import sys
import zipfile
from pathlib import Path

TEXTURE_NAME = "RecRoomLogo_WinterWonderland_Sprite"
# Bundles already replaced/restored by other steps in apply_logo_bundle().
# If the winter sprite ever turns up in one of these, it must be patched
# inside that step's pipeline instead of by a second whole-bundle swap.
OWNED_BUNDLES = {
    "f124b399caea956fb2ae85b8413c07d2.bundle": "normal Flux Rec logo (apply_fluxrec_logo.py)",
    "ae3d187bd734f8e3a2d81ed7bbd7c229.bundle": "tiling backgrounds (apply_fluxrec_tiling.py)",
    "96a9ca784433befa5280ecb885211558.bundle": "Watch settings Export-tab removal",
    "6d3223da354de646ab79d5660dcac9d2.bundle": "shared UI bundle (restore_2026_ui_bundle)",
}
PLACEHOLDERS = ("WINTER_BUNDLE_FILE", "WINTER_MD5")


def fill_winter_consts(rs_text, bundle_file, md5, size):
    """Rewrite the three WINTER_LOGO_* const declarations in main.rs.

    Works on the placeholder values and on already-filled values alike, so
    re-running CI after a logo tweak is safe. Raises ValueError unless every
    declaration is replaced exactly once and no placeholder survives.
    """
    if not re.fullmatch(r"[0-9a-f]{32}\.bundle", bundle_file):
        raise ValueError(f"unexpected winter bundle filename: {bundle_file!r}")
    if not re.fullmatch(r"[0-9a-f]{32}", md5):
        raise ValueError(f"unexpected winter bundle md5: {md5!r}")
    if not isinstance(size, int) or size <= 0:
        raise ValueError(f"unexpected winter bundle size: {size!r}")
    replacements = [
        (r'(const\s+WINTER_LOGO_BUNDLE_FILE\s*:\s*&str\s*=\s*")[^"]*(";)', bundle_file),
        (r'(const\s+WINTER_LOGO_MD5\s*:\s*&str\s*=\s*")[^"]*(";)', md5),
        (r"(const\s+WINTER_LOGO_SIZE\s*:\s*u64\s*=\s*)[0-9_]+(\s*;)", f"{size:_}"),
    ]
    for pattern, value in replacements:
        rs_text, count = re.subn(
            pattern, lambda m: m.group(1) + value + m.group(2), rs_text
        )
        if count != 1:
            raise ValueError(f"expected exactly 1 match for {pattern!r}, got {count}")
    for placeholder in PLACEHOLDERS:
        if placeholder in rs_text:
            raise ValueError(f"placeholder {placeholder} still present after fill")
    return rs_text


def find_winter_bundle(client_zip):
    """Return (zip entry name, bundle bytes) holding the winter Texture2D."""
    import UnityPy

    UnityPy.config.FALLBACK_UNITY_VERSION = "6000.0.27f1"
    matches = []
    candidates = []
    with zipfile.ZipFile(client_zip) as z:
        entries = [
            n
            for n in z.namelist()
            if n.endswith(".bundle") and "StandaloneWindows64" in n
        ]
        print(f"scanning {len(entries)} StandaloneWindows64 bundles")
        for name in entries:
            data = z.read(name)
            try:
                env = UnityPy.load(data)
            except Exception:
                continue
            for obj in env.objects:
                if obj.type.name not in ("Texture2D", "Sprite"):
                    continue
                try:
                    obj_name = obj.peek_name()
                except Exception:
                    continue
                if not obj_name:
                    continue
                if obj.type.name == "Texture2D" and obj_name == TEXTURE_NAME:
                    matches.append(name)
                elif "winter" in obj_name.lower() or "logo" in obj_name.lower():
                    candidates.append(f"{name.split('/')[-1]} {obj.type.name}:{obj_name}")
        by_file = {}
        for name in matches:
            by_file.setdefault(name.split("/")[-1], name)
        if len(by_file) != 1:
            print(f"winter texture bundles: {sorted(by_file)}")
            print("logo/winter candidates found:")
            for line in sorted(set(candidates))[:80]:
                print(f"  {line}")
            raise SystemExit(
                f"expected exactly 1 bundle containing {TEXTURE_NAME}, "
                f"found {len(by_file)}: {sorted(by_file)}"
            )
        entry = next(iter(by_file.values()))
        return entry, z.read(entry)


def patch_bundle(bundle_data, snow_image, scale, preview_dir):
    """Return patched bundle bytes with only the winter texture replaced."""
    import UnityPy
    from PIL import Image

    UnityPy.config.FALLBACK_UNITY_VERSION = "6000.0.27f1"
    env = UnityPy.load(bundle_data)
    original = {o.path_id: o.get_raw_data() for o in env.objects}
    targets = []
    for obj in env.objects:
        if obj.type.name != "Texture2D":
            continue
        tex = obj.read()
        if tex.m_Name == TEXTURE_NAME:
            targets.append((obj, tex))
    if len(targets) != 1:
        raise SystemExit(f"expected exactly 1 {TEXTURE_NAME} Texture2D, got {len(targets)}")
    obj, tex = targets[0]
    width, height = tex.m_Width, tex.m_Height
    print(
        f"texture {TEXTURE_NAME}: {width}x{height} "
        f"format={getattr(tex, 'm_TextureFormat', '?')} mips={tex.m_MipCount}"
    )

    # Fit the snow logo into the original mark's alpha bounding box so it
    # occupies the same visual footprint; fall back to the normal logo
    # patch's 0.70 box if the original pixels cannot be read.
    bbox = None
    try:
        original_image = tex.image.convert("RGBA")
        bbox = original_image.getchannel("A").getbbox()
        if preview_dir:
            original_image.save(Path(preview_dir) / "winter-logo-original.png")
    except Exception as exc:
        print(f"original texture unreadable ({exc}); using 0.70 fit box")
    if bbox:
        print(f"original alpha bbox={bbox} fill={bbox[2]-bbox[0]}x{bbox[3]-bbox[1]}")
        box_w, box_h = (bbox[2] - bbox[0]) * scale, (bbox[3] - bbox[1]) * scale
        centre = ((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
    else:
        box_w, box_h = width * 0.70 * scale, height * 0.70 * scale
        centre = (width / 2, height / 2)

    snow = snow_image.convert("RGBA")
    snow_bbox = snow.getchannel("A").getbbox()
    if snow_bbox:
        snow = snow.crop(snow_bbox)
    ratio = min(box_w / snow.width, box_h / snow.height)
    new_size = (max(1, round(snow.width * ratio)), max(1, round(snow.height * ratio)))
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    canvas.alpha_composite(
        snow.resize(new_size, Image.LANCZOS),
        (round(centre[0] - new_size[0] / 2), round(centre[1] - new_size[1] / 2)),
    )
    if preview_dir:
        canvas.save(Path(preview_dir) / "winter-logo-patched.png")

    tex.set_image(canvas, mipmap_count=tex.m_MipCount)
    tex.save()
    result = env.file.save(packer="lz4")
    check = UnityPy.load(result)
    if len(check.objects) != len(original):
        raise SystemExit("patched bundle object count changed")
    for other in check.objects:
        if other.path_id != obj.path_id and other.get_raw_data() != original[other.path_id]:
            raise SystemExit(f"unintended edit to object {other.path_id}")
    return result


def main(argv=None):
    installer = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-zip", default=r"C:\zipcache\client-20260323.14.zip")
    parser.add_argument("--main-rs", default=str(installer / "src" / "main.rs"))
    parser.add_argument(
        "--out-gz",
        default=str(installer / "assets" / "2026-fluxrec-winter-logo.bundle.gz"),
    )
    parser.add_argument(
        "--snow-b64", default=str(installer / "assets" / "fluxrec-winter-logo.png.b64")
    )
    parser.add_argument("--preview-dir", default="")
    parser.add_argument(
        "--scale",
        type=float,
        default=1.0,
        help="multiplier on the original alpha-bbox fit (default 1.0)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="scan and patch in memory, report sizes, do not rewrite main.rs",
    )
    args = parser.parse_args(argv)

    from PIL import Image
    import io

    snow_image = Image.open(
        io.BytesIO(base64.b64decode(Path(args.snow_b64).read_text()))
    )
    print(f"snow logo: {snow_image.size[0]}x{snow_image.size[1]} {snow_image.mode}")

    entry, bundle_data = find_winter_bundle(args.client_zip)
    bundle_file = entry.split("/")[-1]
    print(f"winter bundle: {entry} stock_bytes={len(bundle_data)}")
    if bundle_file in OWNED_BUNDLES:
        raise SystemExit(
            f"winter sprite lives in {bundle_file}, already owned by "
            f"{OWNED_BUNDLES[bundle_file]}; patch it inside that pipeline "
            "instead of adding a second whole-bundle replacement"
        )

    if args.preview_dir:
        Path(args.preview_dir).mkdir(parents=True, exist_ok=True)
    patched = patch_bundle(bundle_data, snow_image, args.scale, args.preview_dir or None)
    gz = gzip.compress(patched, mtime=0)
    md5 = hashlib.md5(patched).hexdigest()
    print(f"patched: bytes={len(patched)} md5={md5} gz_bytes={len(gz)}")
    if args.dry_run:
        print("dry-run: main.rs and bundle asset not modified")
        return 0

    Path(args.out_gz).write_bytes(gz)
    main_rs = Path(args.main_rs)
    filled = fill_winter_consts(main_rs.read_text(), bundle_file, md5, len(patched))
    main_rs.write_text(filled)
    print(f"wrote {args.out_gz}; filled WINTER_LOGO_* consts in {main_rs} for {bundle_file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
