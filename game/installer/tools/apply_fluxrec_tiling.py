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


def winter_logo_step():
    """Patch RecRoomLogo_WinterWonderland_Sprite (snow-UI login logo) in its
    Windows bundle from the cached client and embed it base64 in main.rs.
    Runs inside apply-fluxrec-tiling.yml (the Windows workflow with the
    client cache); no-op when placeholders are already filled."""
    import base64, hashlib, subprocess, zipfile
    main_rs = Path(__file__).resolve().parent.parent / 'src' / 'main.rs'
    src_text = main_rs.read_text()
    if 'WINTER_B64' not in src_text:
        return
    client = Path(r'C:\zipcache\client-20260323.14.zip')
    if not client.exists():
        print('winter: client cache not present, skipping')
        return
    z = zipfile.ZipFile(client)
    found = []
    for n in z.namelist():
        if not n.endswith('.bundle'):
            continue
        try:
            env = UnityPy.load(z.read(n))
            for obj in env.objects:
                if obj.type.name == 'Texture2D' and obj.peek_name() == 'RecRoomLogo_WinterWonderland_Sprite':
                    found.append(n)
        except Exception:
            pass
    print('winter bundles:', found)
    assert len(found) == 1, found
    stock = Path(r'C:\winter.bundle')
    stock.write_bytes(z.read(found[0]))
    patched = Path(r'C:\winter-patched.bundle.gz')
    # Blue Flux Rec logo with snow on top (owner-supplied bd869a2b), stored
    # base64 because binary assets cannot be pushed through the connector.
    assets = Path(__file__).resolve().parent.parent / 'assets'
    snow_b64 = assets / 'fluxrec-winter-logo.png.b64'
    if snow_b64.exists():
        icon = Path(r'C:\fluxrec-winter-logo.png')
        icon.write_bytes(base64.b64decode(snow_b64.read_text()))
    else:
        icon = assets / 'fluxrec-icon.png'
    subprocess.run([sys.executable, str(Path(__file__).with_name('apply_fluxrec_logo.py')),
                    str(stock), str(icon), str(patched)], check=True)
    raw = gzip.decompress(patched.read_bytes())
    md5 = hashlib.md5(raw).hexdigest()
    b64 = base64.b64encode(patched.read_bytes()).decode()
    src_text = (src_text.replace('WINTER_BUNDLE_FILE', found[0].split('/')[-1])
                        .replace('WINTER_MD5', md5)
                        .replace('WINTER_SIZE', f'{len(raw):_}')
                        .replace('WINTER_B64', b64))
    main_rs.write_text(src_text)
    print(f'winter: {found[0]} md5={md5} size={len(raw)} b64={len(b64)}')


winter_logo_step()
