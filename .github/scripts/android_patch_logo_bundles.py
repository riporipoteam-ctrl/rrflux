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
Requires UnityPy, Pillow (CI installs them).

SIGSEGV fix (2026-12-31): the stock textures are ASTC_RGB_8x8
(format 51). Decoding them (tex.image) and re-encoding via
tex.set_image() both call the native astc_encoder module, which
segfaults (proven locally: decoding both bundles in one process dies
with SIGSEGV at interpreter shutdown; CI died in this step). This
script therefore never touches a native codec:
- original logo placement is the measured alpha bbox below, hardcoded
  as fractions so the original texture is never decoded;
- the replacement is written as uncompressed RGBA32 (format 4) by
  hand (vertical flip + raw RGBA bytes, exactly what UnityPy's
  converter does for RGBA32) instead of set_image(), so
  Texture2DConverter/astc_encoder/etcpak are never imported.
RGBA32 also keeps the snow logo's alpha, which ASTC_RGB would drop.
The bundle packer (lz4) still compresses the raw pixels on disk.
CI still saw an intermittent SIGSEGV in this step after that fix
(identical code passed run #23), so each per-bundle child is
retried in a fresh process up to 5 times and only a complete
UnityFS output is accepted.
"""
import faulthandler
import os
import subprocess
import sys
import tempfile
import zipfile

from PIL import Image

RGBA32 = 4

# entry -> {texture name: alpha bbox of the stock logo as
# (x0, y0, x1, y1) fractions of the 1024x1024 texture, measured
# 2026-12-31 from the stock bundles}
TARGETS = {
    "assets/aa/Android/6f30dd6f3c79b440aa7d68c3cb041eef.bundle": {
        "RecRoomLogo_WinterWonderland_Sprite": (8 / 1024, 80 / 1024, 1002 / 1024, 933 / 1024),
    },
    "assets/aa/Android/f124b399caea956fb2ae85b8413c07d2.bundle": {
        "RecRoomLogo_Sprite": (0.0, 0.0, 1008 / 1024, 1.0),
    },
}


def patch_bundle(data, textures, snow_image):
    # Imported here, not at module level, so the parent process that
    # only spawns per-bundle children never loads UnityPy/native libs.
    import UnityPy

    UnityPy.config.FALLBACK_UNITY_VERSION = "6000.0.27f1"
    print("stage: UnityPy.load", flush=True)
    env = UnityPy.load(data)
    print("stage: loaded, reading objects", flush=True)
    original = {o.path_id: o.get_raw_data() for o in env.objects}
    patched_ids = set()
    for name, bbox_frac in textures.items():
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
        bbox = (
            bbox_frac[0] * width,
            bbox_frac[1] * height,
            bbox_frac[2] * width,
            bbox_frac[3] * height,
        )
        box_w, box_h = bbox[2] - bbox[0], bbox[3] - bbox[1]
        centre = ((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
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
        # Write RGBA32 by hand: Unity texture data is bottom-up, so
        # flip vertically, then raw RGBA bytes. No native codec.
        raw = canvas.transpose(Image.Transpose.FLIP_TOP_BOTTOM).tobytes("raw", "RGBA")
        assert len(raw) == width * height * 4
        tex.image_data = raw
        tex.m_TextureFormat = RGBA32
        tex.m_CompleteImageSize = len(raw)
        if tex.m_MipMap is not None:
            tex.m_MipMap = False
        if tex.m_MipCount is not None:
            tex.m_MipCount = 1
        if tex.m_StreamData is not None:
            tex.m_StreamData.path = ""
            tex.m_StreamData.offset = 0
            tex.m_StreamData.size = 0
        tex.save()
        patched_ids.add(obj.path_id)
    print("stage: env.file.save lz4", flush=True)
    result = env.file.save(packer="lz4")
    print("stage: saved, verifying", flush=True)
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
    # One subprocess per bundle: belt-and-braces isolation so a native
    # crash in one bundle can never take the other (or the parent)
    # with it, and the failing bundle is named by the traceback.
    if len(sys.argv) > 3 and sys.argv[3] == "--one":
        faulthandler.enable()
        entry = sys.argv[4]
        patched = patch_bundle(bundles[entry], TARGETS[entry], snow)
        with open(sys.argv[5], "wb") as f:
            f.write(patched)
        print(f"patched {entry} {len(bundles[entry])} -> {len(patched)}", flush=True)
        sys.stdout.flush()
        os._exit(0)
    with tempfile.TemporaryDirectory(dir=".") as td:
        for entry in TARGETS:
            dest = os.path.join(td, entry)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            # Intermittent native SIGSEGV in CI (run #23 passed this
            # step with identical code, a later run died in it): the
            # crash is in UnityPy's native deps (lz4/brotli/Pillow),
            # not deterministic. Retry the isolated per-bundle child
            # in a fresh process; accept only a complete UnityFS
            # bundle on disk. A deterministic failure still fails
            # loudly after the last attempt.
            last_rc = None
            for attempt in range(1, 6):
                if os.path.exists(dest):
                    os.remove(dest)
                proc = subprocess.run(
                    [sys.executable, os.path.abspath(__file__), apk, logo_path,
                     "--one", entry, dest],
                )
                last_rc = proc.returncode
                ok = (
                    proc.returncode == 0
                    and os.path.exists(dest)
                    and os.path.getsize(dest) > 1024
                    and open(dest, "rb").read(7) == b"UnityFS"
                )
                print(f"attempt {attempt} {entry} rc={proc.returncode} ok={ok}", flush=True)
                if ok:
                    break
            else:
                raise SystemExit(
                    f"logo bundle patch failed after 5 attempts: {entry} rc={last_rc}"
                )
            print(f"patched {entry} {len(bundles[entry])} -> {os.path.getsize(dest)}", flush=True)
        subprocess.run(
            ["zip", "-q", "-D", os.path.abspath(apk), "-r", "assets"],
            cwd=td,
            check=True,
        )
    with zipfile.ZipFile(apk) as z:
        after = z.namelist()
    assert len(after) == len(names), (len(names), len(after))
    print(f"LOGO_BUNDLES_OK bundles={len(TARGETS)} entries={len(after)}", flush=True)
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
