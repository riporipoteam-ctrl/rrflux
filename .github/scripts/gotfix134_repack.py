import sys, os, hashlib
from zipfile import ZipFile, ZipInfo, ZIP_STORED, ZIP_DEFLATED

cand, outfits_dir, hook_path, out_path = sys.argv[1:5]
zin = ZipFile(cand)
hook = open(hook_path, 'rb').read()
have = set()
for it in zin.infolist():
    have.add(it.filename.rsplit('/', 1)[-1])
zout = ZipFile(out_path, 'w', allowZip64=True)
replaced = 0
for item in zin.infolist():
    if item.filename == 'lib/arm64-v8a/libfluxrec_mobile.so':
        e = ZipInfo(item.filename)
        e.compress_type = ZIP_STORED
        e.external_attr = 0o755 << 16
        zout.writestr(e, hook)
        replaced += 1
        continue
    with zin.open(item) as r, zout.open(item, 'w') as w:
        while True:
            b = r.read(1048576)
            if not b: break
            w.write(b)
added = 0
outfit_bytes = 0
if os.path.isdir(outfits_dir):
    for fn in sorted(os.listdir(outfits_dir)):
        if not fn.endswith('.bundle') or fn in have: continue
        data = open(os.path.join(outfits_dir, fn), 'rb').read()
        e = ZipInfo('assets/aa/Android/' + fn)
        e.compress_type = ZIP_DEFLATED
        zout.writestr(e, data)
        added += 1
        outfit_bytes += len(data)
zout.close()
zin.close()
print('replaced', replaced, 'hook', hashlib.sha256(hook).hexdigest()[:16], 'outfits_added', added, 'outfit_bytes', outfit_bytes)
