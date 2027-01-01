#!/usr/bin/env python3
"""gotfix211 NSC: cleartext only for workers.dev + madebycmo.com.

Replaces the APK's existing compiled network-security-config resource with a
compiled AXML permitting cleartext to those domains (includeSubdomains).
If no NSC resource exists, flips android:usesCleartextTraffic to true in the
binary manifest when present (broader fallback, logged). Run on unsigned APK
before signing: gotfix211_nsc.py unsigned.apk
"""
import struct, sys, zipfile, os, shutil

DOMAINS = ["workers.dev", "madebycmo.com"]

def axml_nsc():
    strings = ["network-security-config", "domain-config", "cleartextTrafficPermitted",
               "domain", "includeSubdomains", "base-config"] + DOMAINS
    idx = {s: i for i, s in enumerate(strings)}
    # string pool (UTF-8)
    offsets, data = [], b""
    for s in strings:
        offsets.append(len(data))
        b = s.encode()
        data += bytes([len(s), len(b)]) + b + b"\x00"
    while len(data) % 4:
        data += b"\x00"
    pool_size = 28 + 4 * len(strings) + len(data)
    pool = struct.pack("<HHIIIIII", 0x0001, 28, pool_size, len(strings), 0, 0x100,
                       28 + 4 * len(strings), 0)
    pool += b"".join(struct.pack("<I", o) for o in offsets) + data
    def start(name, attrs):
        out = struct.pack("<HHIIIIIHHHHHH", 0x0102, 16, 36 + 20 * len(attrs), 0, 0xFFFFFFFF,
                          0xFFFFFFFF, idx[name], 20, 20, len(attrs), 0, 0, 0)
        for aname, val in attrs:
            out += struct.pack("<IIIHBBI", 0xFFFFFFFF, idx[aname], 0xFFFFFFFF, 8, 0, 0x12,
                               0xFFFFFFFF if val else 0)
        return out
    def end(name):
        return struct.pack("<HHIIIII", 0x0103, 16, 24, 0, 0xFFFFFFFF, 0xFFFFFFFF, idx[name])
    def text(s):
        return struct.pack("<HHIIIHBBI", 0x0104, 16, 28, 0, 0xFFFFFFFF, idx[s], 8, 0, 0x03, idx[s])
    body = start("network-security-config", [])
    body += start("domain-config", [("cleartextTrafficPermitted", True)])
    for d in DOMAINS:
        body += start("domain", [("includeSubdomains", True)]) + text(d) + end("domain")
    body += end("domain-config")
    body += start("base-config", [("cleartextTrafficPermitted", False)]) + end("base-config")
    body += end("network-security-config")
    total = 8 + len(pool) + len(body)
    return struct.pack("<HHI", 0x0003, 8, total) + pool + body

def flip_cleartext(manifest):
    data = bytearray(manifest)
    if len(data) < 8 or struct.unpack_from("<H", data, 0)[0] != 0x0003:
        return bytes(data), False
    strings, pos = [], 8
    chunks = []
    while pos + 8 <= len(data):
        typ, hdr, size = struct.unpack_from("<HHI", data, pos)
        if size < 8:
            break
        chunks.append((typ, pos, size))
        if typ == 0x0001:
            count, _styles, flags, start = struct.unpack_from("<IIII", data, pos + 8)
            offs = [struct.unpack_from("<I", data, pos + hdr + 4 * i)[0] for i in range(count)]
            for o in offs:
                p = pos + start + o
                if flags & 0x100:
                    n = data[p + 1]
                    strings.append(data[p + 2:p + 2 + n].decode("utf-8", "replace"))
                else:
                    n = struct.unpack_from("<H", data, p)[0]
                    strings.append(data[p + 2:p + 2 + 2 * n].decode("utf-16-le", "replace"))
        pos += size
    flipped = False
    for typ, pos, size in chunks:
        if typ != 0x0102:
            continue
        name_i = struct.unpack_from("<I", data, pos + 20)[0]
        if name_i >= len(strings) or strings[name_i] != "application":
            continue
        attr_count = struct.unpack_from("<H", data, pos + 28)[0]
        for i in range(attr_count):
            a = pos + 36 + 20 * i
            aname_i = struct.unpack_from("<I", data, a + 4)[0]
            if aname_i < len(strings) and strings[aname_i] == "usesCleartextTraffic":
                struct.pack_into("<I", data, a + 16, 0xFFFFFFFF)
                flipped = True
    return bytes(data), flipped

def main():
    apk = sys.argv[1]
    zin = zipfile.ZipFile(apk)
    names = zin.namelist()
    nsc = [n for n in names if "network" in n.lower() and "security" in n.lower() and n.endswith(".xml")]
    print("gotfix211 NSC entries:", nsc)
    tmp = apk + ".nsc-tmp"
    replaced = flipped = False
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            blob = zin.read(item.filename)
            if item.filename in nsc:
                blob = axml_nsc()
                replaced = True
                print("gotfix211 NSC replaced", item.filename, "cleartext", DOMAINS)
            elif item.filename == "AndroidManifest.xml" and not nsc:
                blob, flipped = flip_cleartext(blob)
                print("gotfix211 NSC fallback usesCleartextTraffic flip:", flipped)
            zout.writestr(item, blob)
    zin.close()
    if not replaced and not flipped:
        print("gotfix211 NSC: no NSC entry and no usesCleartextTraffic attr; cleartext relies on manifest default")
    shutil.move(tmp, apk)

if __name__ == "__main__":
    main()
