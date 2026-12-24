"""Swap the Flux Rec logo textures inside the 2026 branding bundle. Requires UnityPy, etcpak, Pillow.

Usage: python apply_fluxrec_logo.py in.bundle(.gz) icon.png out.bundle.gz
Replaces RecRoomLogo_Sprite (login / loading logo), RecRoomLogo_Sprite_Shadow and
rr_tiling_logo (Watch background tile) and RecRoomLogo_WinterWonderland_Sprite
(the snow-UI login logo, in its own bundle) with the single Flux Rec icon. Every other
object is verified byte-identical after the save.

The icon keeps its aspect ratio: it is fitted inside a scale*size box and centred,
so a wide or tall mark is never squashed into a square or clipped by the border.
"""
import gzip, hashlib, sys
from pathlib import Path
import UnityPy
from PIL import Image, ImageFilter

UnityPy.config.FALLBACK_UNITY_VERSION = '6000.0.27f1'
src, icon_path, dst = map(Path, sys.argv[1:])
data = src.read_bytes()
if data[:2] == b'\x1f\x8b':
    data = gzip.decompress(data)
env = UnityPy.load(data)
original = {o.path_id: o.get_raw_data() for o in env.objects}
icon = Image.open(icon_path).convert('RGBA')


# Trim the icon to its visible pixels first so the padding below is real padding.
_bb = icon.getchannel('A').getbbox()
if _bb:
    icon = icon.crop(_bb)


def fit(size, scale, height=None):
    """Fit the icon inside (width*scale, height*scale), keeping its aspect ratio.

    Textures are not always square: drawing a square image into a wide/tall texture
    stretched and clipped the mark (the 'still cropped' logo)."""
    width, height = size, (height or size)
    canvas = Image.new('RGBA', (width, height), (0, 0, 0, 0))
    bw, bh = max(1, int(width * scale)), max(1, int(height * scale))
    w, h = icon.size
    ratio = min(bw / w, bh / h)
    nw, nh = max(1, int(round(w * ratio))), max(1, int(round(h * ratio)))
    im = icon.resize((nw, nh), Image.LANCZOS)
    canvas.alpha_composite(im, ((width - nw) // 2, (height - nh) // 2))
    return canvas


def logo(size, height=None):
    # 0.78: generous transparent padding on every side so neither the sprite border
    # nor the UI mask clips the mark.
    return fit(size, 0.70, height)


def shadow(size, height=None):
    a = logo(size, height).getchannel('A').filter(ImageFilter.GaussianBlur(size // 64))
    out = Image.new('RGBA', (size, height or size), (0, 0, 0, 0))
    out.putalpha(a.point(lambda v: v * 6 // 10))
    return out


def tile(size, height=None):
    t = fit(size, 0.55, height)
    white = Image.new('RGBA', (size, height or size), (255, 255, 255, 0))
    white.putalpha(t.getchannel('A').point(lambda v: v * 45 // 100))
    return white


makers = {'RecRoomLogo_Sprite': logo, 'RecRoomLogo_Sprite_Shadow': shadow, 'rr_tiling_logo': tile,
          'RecRoomLogo_WinterWonderland_Sprite': logo}
changed = set()
for obj in env.objects:
    if obj.type.name != 'Texture2D':
        continue
    tex = obj.read()
    if tex.m_Name not in makers:
        continue
    tex.set_image(makers[tex.m_Name](tex.m_Width, tex.m_Height), mipmap_count=tex.m_MipCount)
    tex.save()
    changed.add(obj.path_id)
# Normal logo bundle carries 3, winter bundle carries just the winter logo.
assert 1 <= len(changed) <= 3, f'expected 1-3 logo textures, got {len(changed)}'
result = env.file.save(packer='lz4')
check = UnityPy.load(result)
assert len(check.objects) == len(original)
for obj in check.objects:
    if obj.path_id not in changed:
        assert obj.get_raw_data() == original[obj.path_id], f'Unintended edit: {obj.path_id}'
dst.write_bytes(gzip.compress(result, mtime=0))
print(f'changed={len(changed)} bytes={len(result)} md5={hashlib.md5(result).hexdigest()}')
