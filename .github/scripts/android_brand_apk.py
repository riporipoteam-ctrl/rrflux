#!/usr/bin/env python3
"""Brand the merged Android APK with the exact Flux Rec snow logo.

2026-12-31 phone report: Android UI/logo is not PC (stock orange Rec Room
icon + splash, summer look). Root cause: the budget204/205 pipeline never
replaced res/mipmap* or the Unity splash -- branding tooling existed
(make_brand_assets.py / BrandApk) but only the standalone/branded test
workflows called it, never the phone pipeline. PC gets the snow logo from
the launcher (icon + logo bundle); Android shipped stock assets.

Usage: android_brand_apk.py <merged-raw.apk> <snow-logo.png>
Replaces, in place via zip update (entry count must not change):
  res/mipmap-*/app_icon.png, app_icon_round.png  (snow on white)
  res/mipmap-*/ic_launcher_foreground.png         (snow, transparent pad)
  res/mipmap-*/ic_launcher_background.png         (solid Flux blue)
  res/drawable/unity_static_splash.png            (snow centred on white)
Fails loudly if fewer than 20 entries were replaced or the entry count
changed, so a silent stock-logo build can never ship again.
Requires Pillow (CI: pip install pillow).
"""
import io
import os
import subprocess
import sys
import tempfile
import zipfile

from PIL import Image

apk, logo_path = sys.argv[1], sys.argv[2]
logo = Image.open(logo_path).convert("RGBA")
# Trim transparent border so the mark fills the icon like PC.
bbox = logo.getbbox()
if bbox:
    logo = logo.crop(bbox)


def fitted(size, scale, bg):
    w, h = size
    canvas = Image.new("RGBA", (w, h), bg)
    tw, th = max(1, int(w * scale)), max(1, int(h * scale))
    mark = logo.copy()
    mark.thumbnail((tw, th), Image.LANCZOS)
    canvas.alpha_composite(mark, ((w - mark.width) // 2, (h - mark.height) // 2))
    return canvas


def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


with zipfile.ZipFile(apk) as z:
    names = z.namelist()
    targets = {}
    for n in names:
        base = os.path.basename(n)
        if n.startswith("res/mipmap-") and base in (
            "app_icon.png",
            "app_icon_round.png",
            "ic_launcher_foreground.png",
            "ic_launcher_background.png",
        ):
            targets[n] = base
        elif n == "res/drawable/unity_static_splash.png":
            targets[n] = base
    sizes = {}
    for n in targets:
        with z.open(n) as f:
            sizes[n] = Image.open(io.BytesIO(f.read())).size

if len(targets) < 20:
    raise SystemExit(f"branding targets too few: {len(targets)} {sorted(targets)}")

with tempfile.TemporaryDirectory(dir=".") as td:
    for n, base in sorted(targets.items()):
        size = sizes[n]
        if base in ("app_icon.png", "app_icon_round.png"):
            img = fitted(size, 0.92, (255, 255, 255, 255))
        elif base == "ic_launcher_foreground.png":
            img = fitted(size, 0.72, (0, 0, 0, 0))
        elif base == "ic_launcher_background.png":
            img = Image.new("RGBA", size, (10, 90, 160, 255))
        else:  # splash
            img = fitted(size, 0.38, (255, 255, 255, 255))
        dest = os.path.join(td, n)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(png_bytes(img))
    # zip update: replaces same-named entries, keeps every other entry.
    subprocess.run(
        ["zip", "-q", "-D", os.path.abspath(apk), "-r", "res"],
        cwd=td,
        check=True,
    )

with zipfile.ZipFile(apk) as z:
    after = z.namelist()
    assert len(after) == len(names), (len(names), len(after))
    for n in targets:
        assert n in after, n
print(f"BRANDING_OK replaced={len(targets)} entries={len(after)}")
