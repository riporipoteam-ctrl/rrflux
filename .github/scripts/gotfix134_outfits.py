import json, os, sys, struct, zipfile
import lz4.block

NULL = bytes([0])

def u32be(b, p): return struct.unpack_from('>I', b, p)[0]
def i32le(b, p): return struct.unpack_from('<i', b, p)[0]
def cstr(b, p):
    e = b.index(0, p)
    return b[p:e], e + 1
def decomp(t, raw, usize):
    if t == 0: return raw
    if t in (2, 3): return lz4.block.decompress(raw, uncompressed_size=usize)
    raise Exception('unsupported-comp-' + str(t))
def comp(t, raw):
    if t == 0: return raw
    if t == 3: return lz4.block.compress(raw, store_size=False, mode='high_compression')
    if t == 2: return lz4.block.compress(raw, store_size=False)
    raise Exception('unsupported-comp-' + str(t))

def parse_bi(ct, data, cand, cbi, ubi):
    last = None
    for off in cand:
        if off < 0 or off + cbi > len(data): continue
        try:
            bi = decomp(ct, data[off:off + cbi], ubi)
            q = 16
            nblocks = u32be(bi, q); q += 4
            if nblocks < 1 or nblocks > 64: raise Exception('bad-nblocks-' + str(nblocks))
            blocks = []
            for i in range(nblocks):
                us = u32be(bi, q); cs = u32be(bi, q + 4); fl = struct.unpack_from('>H', bi, q + 8)[0]; q += 10
                blocks.append([us, cs, fl])
            if q > len(bi): raise Exception('bi-short')
            return off, bi, blocks, bi[q:]
        except Exception as e:
            last = e
    raise last

def parse(data):
    if data[:7] != b'UnityFS':
        raise Exception('not-unityfs')
    p = 8
    version = u32be(data, p); p += 4
    uv, p = cstr(data, p)
    ur, p = cstr(data, p)
    size_off = p
    p += 8
    cbi = u32be(data, p); p += 4
    ubi = u32be(data, p); p += 4
    flags = u32be(data, p); p += 4
    if version >= 7:
        p = (p + 15) & ~15
    hdr_end = p
    ct = flags & 0x3F
    at_end = (flags & 0x80) != 0
    if at_end:
        cand = [len(data) - cbi, (len(data) - cbi) & ~15]
    else:
        cand = [hdr_end]
    bi_off, bi, blocks, tail = parse_bi(ct, data, cand, cbi, ubi)
    if at_end:
        cand_data = [hdr_end]
    else:
        x = hdr_end + cbi
        cand_data = [x, (x + 15) & ~15]
    chosen = None
    lasterr = None
    for ds in cand_data:
        try:
            offs = []
            cur = ds
            for us, cs, fl in blocks:
                offs.append(cur); cur += cs
            us0, cs0, fl0 = blocks[0]
            if offs[0] + cs0 > len(data): raise Exception('block0-oob')
            b0 = decomp(fl0 & 0x3F, data[offs[0]:offs[0] + cs0], us0)
            chosen = (ds, offs, b0)
            break
        except Exception as e:
            lasterr = e
    if chosen is None:
        raise lasterr
    ds, offs, b0 = chosen
    pad = 0 if at_end else max(0, ds - (hdr_end + cbi))
    return dict(version=version, uv=uv, ur=ur, size_off=size_off, cbi=cbi, ubi=ubi, flags=flags, ct=ct, at_end=at_end, hdr_end=hdr_end, bi=bi, blocks=blocks, tail=tail, offs=offs, data_start=ds, b0=b0, pad=pad)

def find_tp(b0):
    sfver = u32be(b0, 8)
    cand = [48 if sfver >= 22 else 20, 20, 48]
    for mo in cand:
        try:
            e = b0.index(0, mo)
        except Exception:
            continue
        if e - mo < 3 or e - mo > 48: continue
        s = b0[mo:e]
        if not all(32 <= c < 127 for c in s): continue
        tp = i32le(b0, e + 1)
        if 1 <= tp <= 40:
            return mo, s.decode('ascii', 'replace'), e + 1, tp, sfver
    return None

def patch(path):
    data = open(path, 'rb').read()
    h = parse(data)
    us0, cs0, fl0 = h['blocks'][0]
    b0 = h['b0']
    found = find_tp(b0)
    if found is None:
        return 'no-tp'
    mo, uvs, tp_off, tp, sfver = found
    if tp == 13:
        return 'already-13'
    if tp != 9:
        return 'unexpected-' + str(tp)
    b0p = bytearray(b0)
    struct.pack_into('<i', b0p, tp_off, 13)
    b0p = bytes(b0p)
    ct0 = fl0 & 0x3F
    bc0 = comp(ct0, b0p)
    if len(bc0) == cs0:
        out = bytearray(data)
        out[h['offs'][0]:h['offs'][0] + cs0] = bc0
        out = bytes(out)
        open(path, 'wb').write(out)
        h2 = parse(out)
        f2 = find_tp(h2['b0'])
        return ('inplace' if (f2 and f2[3] == 13) else 'inplace-verify-fail')
    newdata = []
    newblocks = []
    for i, (us, cs, fl) in enumerate(h['blocks']):
        raw = decomp(fl & 0x3F, data[h['offs'][i]:h['offs'][i] + cs], us)
        if i == 0: raw = b0p
        enc = comp(fl & 0x3F, raw)
        newblocks.append([us, len(enc), fl])
        newdata.append(enc)
    nbi = bytearray()
    nbi += h['bi'][:16]
    nbi += struct.pack('>I', len(newblocks))
    for us, cs, fl in newblocks:
        nbi += struct.pack('>IIH', us, cs, fl)
    nbi += h['tail']
    nbi_comp = comp(h['ct'], bytes(nbi))
    header = bytearray()
    header += b'UnityFS' + NULL
    header += struct.pack('>I', h['version'])
    header += h['uv'] + NULL
    header += h['ur'] + NULL
    size_off = len(header)
    header += bytes(8)
    header += struct.pack('>III', len(nbi_comp), len(nbi), h['flags'])
    if h['version'] >= 7:
        while len(header) % 16 != 0:
            header += NULL
    if h['at_end']:
        body = b''.join(newdata) + nbi_comp
    else:
        body = bytearray(nbi_comp)
        if h['pad'] > 0:
            while (len(header) + len(body)) % 16 != 0:
                body += NULL
        body += b''.join(newdata)
        body = bytes(body)
    struct.pack_into('>q', header, size_off, len(header) + len(body))
    out = bytes(header) + body
    open(path, 'wb').write(out)
    h2 = parse(out)
    f2 = find_tp(h2['b0'])
    return ('rebuilt' if (f2 and f2[3] == 13) else 'rebuilt-verify-fail')

def main():
    stream_apk, ipa_path, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    os.makedirs(out_dir, exist_ok=True)
    apk = zipfile.ZipFile(stream_apk)
    data = json.loads(apk.read('assets/CustomAssetPacksData.json'))
    names = set()
    for e in data.get('Entries', []):
        names.update(e.get('AssetBundles', []))
    ipa = zipfile.ZipFile(ipa_path)
    idx = {}
    for n in ipa.namelist():
        if n.endswith('.bundle'):
            idx[os.path.basename(n)] = n
    counts = {}
    got = 0
    total = 0
    miss = []
    for b in sorted(names):
        fn = b if b.endswith('.bundle') else b + '.bundle'
        n = idx.get(fn)
        if n is None:
            miss.append(fn)
            continue
        p = os.path.join(out_dir, fn)
        open(p, 'wb').write(ipa.read(n))
        try:
            r = patch(p)
        except Exception as ex:
            r = 'error:' + type(ex).__name__ + ':' + str(ex)[:100]
        counts[r] = counts.get(r, 0) + 1
        if r in ('inplace', 'rebuilt', 'already-13'):
            got += 1
            total += os.path.getsize(p)
        else:
            os.unlink(p)
    print('outfits', len(names), 'extracted', got, 'missing', len(miss), 'bytes', total)
    print('counts', counts)
    print('miss sample', miss[:10])
    if got == 0:
        raise SystemExit('no outfit bundles extracted')

main()
