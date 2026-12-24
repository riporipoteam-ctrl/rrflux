"""Replace Rec Room logo tiling backgrounds with a Flux Rec icon pattern. Requires UnityPy, etcpak, Pillow.

Usage: python apply_fluxrec_tiling.py in.bundle(.gz) icon.png out.bundle.gz NAME [NAME...]
Each named Texture2D keeps its size and colours: the background colour and the pattern
colour are read from the original, then the Flux Rec icon is drawn as a staggered grid.
Every other object is verified byte-identical after the save.
"""
import gzip, hashlib, os, sys
from collections import Counter
from pathlib import Path
import UnityPy
from PIL import Image

UnityPy.config.FALLBACK_UNITY_VERSION = '6000.0.27f1'
src, icon_path, dst = map(Path, sys.argv[1:4])
names = set(sys.argv[4:])
data = src.read_bytes()
if data[:2] == b'\x1f\x8b':
    data = gzip.decompress(data)
env = UnityPy.load(data)
original = {o.path_id: o.get_raw_data() for o in env.objects}
icon = Image.open(icon_path).convert('RGBA')
icon = icon.crop(icon.getchannel('A').getbbox())

def pattern(orig):
    w, h = orig.size
    small = orig.convert('RGBA').resize((max(1, w // 4), max(1, h // 4)))
    px = list(small.getdata())
    q = Counter((r // 8, g // 8, b // 8, a // 8) for r, g, b, a in px)
    key = q.most_common(1)[0][0]
    near = [p for p in px if (p[0] // 8, p[1] // 8, p[2] // 8, p[3] // 8) == key]
    bg = tuple(sum(c[i] for c in near) // len(near) for i in range(4))
    far = [p for p in px if sum(abs(p[i] - bg[i]) for i in range(4)) > 24]
    fg = tuple(sum(c[i] for c in far) // len(far) for i in range(4)) if far else \
        tuple(max(0, bg[i] - 18) for i in range(3)) + (bg[3],)
    if len(q) == 1 or bg[3] < 16 or max(bg[:3]) < 16:
        # Texture data not readable (streamed or blank): use the stock beige pattern colours.
        bg, fg = (197, 179, 164, 255), (175, 158, 145, 255)
    out = Image.new('RGBA', (w, h), bg)
    cols = 8 if w >= h else 6
    step = w / cols
    rows = max(2, round(h / step))
    stepy = h / rows
    s = int(min(step, stepy) * 0.55)
    im = icon.resize((s, int(s * icon.height / icon.width)), Image.LANCZOS)
    mask = im.getchannel('A')
    stamp = Image.new('RGBA', im.size, fg)
    # Exact fractional spacing so the grid tiles seamlessly with no doubled edge icons.
    for r in range(-1, rows + 1):
        cy = int((r + 0.5) * stepy)
        for i in range(-1, cols + 1):
            cx = int((i + 0.5 + 0.5 * (r % 2)) * step)
            out.paste(stamp, (cx - im.width // 2, cy - im.height // 2), mask)
    print(f'  bg={bg} fg={fg} size={w}x{h}')
    return out

changed = set()
for obj in env.objects:
    if obj.type.name != 'Texture2D':
        continue
    tex = obj.read()
    if tex.m_Name not in names:
        continue
    print(tex.m_Name)
    img = pattern(tex.image)
    if os.environ.get('PREVIEW'):
        img.save(Path(os.environ['PREVIEW']) / f'{tex.m_Name}.png')
    tex.set_image(img, mipmap_count=tex.m_MipCount)
    tex.save()
    changed.add(obj.path_id)
assert changed, f'none of {names} found'
result = env.file.save(packer='lz4')
check = UnityPy.load(result)
assert len(check.objects) == len(original)
for obj in check.objects:
    if obj.path_id not in changed:
        assert obj.get_raw_data() == original[obj.path_id], f'Unintended edit: {obj.path_id}'
dst.write_bytes(gzip.compress(result, mtime=0))
print(f'changed={len(changed)} bytes={len(result)} md5={hashlib.md5(result).hexdigest()}')


# The Winter Wonderland snow-UI logo is patched separately by
# tools/apply_fluxrec_winter_logo.py (apply-fluxrec-winter-logo.yml); it used
# to live here as winter_logo_step(), which silently no-opped because its
# placeholder names never matched main.rs.
