#!/usr/bin/env python3
"""Patch Android in-game logo textures with the exact Flux Rec snow logo.

PC parity: the launcher swaps the normal logo bundle
(apply_fluxrec_logo.py, RecRoomLogo_Sprite) and the Winter Wonderland
login logo bundle (apply_fluxrec_winter_logo.py,
RecRoomLogo_WinterWonderland_Sprite) on Windows. The Android pipeline
never did either, so the phone showed stock orange/summer Rec Room logos
in-game even though the same 2026 build runs everywhere.

Usage: android_patch_logo_bundles.py <merged-raw.apk> <snow-logo.png>
Patches both textures in their Android Addressables bundles inside the
APK (zip update, entry count unchanged), verifies every other object in
each bundle is byte-identical, and fails loudly if a texture is missing.
Requires UnityPy, etcpak, Pillow (CI installs them).
"""
import os
import subprocess
import sys
import tempfile
import zipfile

import UnityPy
from PIL import Image

UnityPy.config.FALLBACK_UNITY_VERSION = "6000.0.27f1"

TARGETS = {
    "assets/aa/Android/6f30dd6f3c79b440aa7d68c3cb041eef.bundle": [
        "RecRoomLogo_WinterWonderland_Sprite"
    ],
    "assets/aa/Android/f124b399caea956fb2ae85b8413c07d2.bundle": [
        "RecRoomLogo_Sprite"
    ],
}


def patch_bundle(data, texture_names, snow_image):
    env = UnityPy.load(data)
    original = {o.path_id: o.get_raw_data() for o in env.objects}
    patched_ids = set()
    for name in texture_names:
        targets = []
        for obj in env.objects:
            if obj.type.name != "Texture2D":
                continue
            try:
                if obj.peek_name() != name:
                    continue
            except Exception:
                continue
            targets.append((obj, obj.read()))
        if len(targets) != 1:
            raise SystemExit(f"expected exactly 1 {name} Texture2D, got {len(targets)}")
        obj, tex = targets[0]
        width, height = tex.m_Width, tex.m_Height
        print(f"texture {name}: {width}x{height} format={tex.m_TextureFormat} mips={tex.m_MipCount}", flush=True)
        bbox = None
        try:
            bbox = tex.image.convert("RGBA").getchannel("A").getbbox()
        except Exception as exc:
            print(f"original texture unreadable ({exc}); using 0.70 fit box", flush=True)
        if bbox:
            box_w, box_h = bbox[2] - bbox[0], bbox[3] - bbox[1]
            centre = ((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
        else:
            box_w, box_h = width * 0.70, height * 0.70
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
        tex.set_image(canvas, mipmap_count=tex.m_MipCount)
        tex.save()
        patched_ids.add(obj.path_id)
    result = env.file.save(packer="lz4")
    check = UnityPy.load(result)
    if len(check.objects) != len(original):
        raise SystemExit("patched bundle object count changed")
    for other in check.objects:
        if other.path_id not in patched_ids and other.get_raw_data() != original[other.path_id]:
            raise SystemExit(f"unintended edit to object {other.path_id}")
    return result


def main():
    apk, logo_path = sys.argv[1], sys.argv[2]
    snow = Image.open(logo_path).convert("RGBA")
    with zipfile.ZipFile(apk) as z:
        names = z.namelist()
        bundles = {n: z.read(n) for n in TARGETS}
    # One subprocess per bundle: patching both in-process segfaults
    # (UnityPy/etcpak native state, proven locally 2026-12-31).
    if len(sys.argv) > 3 and sys.argv[3] == "--one":
        entry = sys.argv[4]
        patched = patch_bundle(bundles[entry], TARGETS[entry], snow)
        with open(sys.argv[5], "wb") as f:
            f.write(patched)
        print(f"patched {entry} {len(bundles[entry])} -> {len(patched)}", flush=True)
        sys.stdout.flush()
        os._exit(0)
    with tempfile.TemporaryDirectory(dir=".") as td:
        for entry, textures in TARGETS.items():
            dest0 = os.path.join(td, entry)
            os.makedirs(os.path.dirname(dest0), exist_ok=True)
            subprocess.run(
                [sys.executable, os.path.abspath(__file__), apk, logo_path,
                 "--one", entry, dest0],
                check=True,
            )
            patched = open(dest0, "rb").read()
            dest = os.path.join(td, entry)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(patched)
            print(f"patched {entry} {len(bundles[entry])} -> {len(patched)}", flush=True)
        subprocess.run(
            ["zip", "-q", "-D", os.path.abspath(apk), "-r", "assets"],
            cwd=td,
            check=True,
        )
    with zipfile.ZipFile(apk) as z:
        after = z.namelist()
    assert len(after) == len(names), (len(names), len(after))
    print(f"LOGO_BUNDLES_OK bundles={len(TARGETS)} entries={len(after)}", flush=True)
    # UnityPy/etcpak can segfault during interpreter shutdown after all
    # work is done and verified; exit hard so CI sees the real result.
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
