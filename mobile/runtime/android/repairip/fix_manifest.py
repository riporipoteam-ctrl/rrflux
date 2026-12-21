#!/usr/bin/env python3
"""Patch the application class in a translated APK's binary AndroidManifest.xml.

RePairip 1.9.10 drops every com.pairip.* class and only restores the original
Application class in the manifest when com.pairip.application.Application
extends a custom class. Rec Room's PairIP Application extends
android.app.Application directly, so the manifest is left pointing at the
removed com.pairip.application.Application and the process dies at launch with
ClassNotFoundException. Rewrite that string pool entry to
android.app.Application (the app's real class) and repack the binary XML.
"""

from __future__ import annotations

import struct
import sys

RES_STRING_POOL_TYPE = 0x0001
RES_XML_TYPE = 0x0003
UTF8_FLAG = 0x100
OLD_NAME = b"com.pairip.application.Application"
NEW_NAME = b"android.app.Application"
OLD_UTF16 = OLD_NAME.decode("ascii").encode("utf-16-le")


def _short_read(data, pos):
    v = data[pos]
    pos += 1
    if v & 0x80:
        v = ((v & 0x7F) << 8) | data[pos]
        pos += 1
    return v, pos


def _short_write(length):
    if length > 0x7F:
        return bytes([0x80 | ((length >> 8) & 0xFF), length & 0xFF])
    return bytes([length])


def _entry(pool, start, utf8):
    pos = start
    if utf8:
        _, pos = _short_read(pool, pos)
        nbytes, pos = _short_read(pool, pos)
        return pool[pos:pos + nbytes], pos + nbytes + 1
    v = struct.unpack_from("<H", pool, pos)[0]
    pos += 2
    if v & 0x8000:
        v = ((v & 0x7FFF) << 16) | struct.unpack_from("<H", pool, pos)[0]
        pos += 2
    return pool[pos:pos + v * 2], pos + v * 2 + 2


def patch_axml_report(data):
    rtype, rheader, rsize = struct.unpack_from("<HHI", data, 0)
    assert rtype == RES_XML_TYPE, rtype
    assert rsize == len(data), (rsize, len(data))
    ctype, cheader, csize = struct.unpack_from("<HHI", data, 8)
    assert ctype == RES_STRING_POOL_TYPE, ctype
    pool = data[8:8 + csize]
    nstr, nstyle, flags, strings_start, styles_start = struct.unpack_from("<IIIII", pool, 8)
    utf8 = bool(flags & UTF8_FLAG)
    offs = struct.unpack_from("<%dI" % nstr, pool, cheader)
    target = OLD_NAME if utf8 else OLD_UTF16
    entries = []
    replaced = 0
    for i in range(nstr):
        start = strings_start + offs[i]
        text, end = _entry(pool, start, utf8)
        if text == target:
            if utf8:
                entries.append(_short_write(len(NEW_NAME)) + _short_write(len(NEW_NAME)) + NEW_NAME + b"\x00")
            else:
                entries.append(struct.pack("<H", len(NEW_NAME)) + NEW_NAME.decode("ascii").encode("utf-16-le") + b"\x00\x00")
            replaced += 1
        else:
            entries.append(pool[start:end])
    assert replaced > 0, "com.pairip.application.Application not found in string pool"

    new_offs = []
    blob = bytearray()
    for entry in entries:
        new_offs.append(len(blob))
        blob += entry
    blob += b"\x00" * ((-len(blob)) % 4)

    styles = pool[styles_start:] if nstyle else b""
    strings_start_new = cheader + 4 * nstr + 4 * nstyle
    styles_start_new = strings_start_new + len(blob) if nstyle else 0
    body = struct.pack("<IIIII", nstr, nstyle, flags, strings_start_new, styles_start_new)
    body += struct.pack("<%dI" % nstr, *new_offs)
    if nstyle:
        body += pool[cheader + 4 * nstr:cheader + 4 * nstr + 4 * nstyle]
    body += bytes(blob) + styles
    # Chunk size covers the 8-byte chunk header plus the rebuilt body.
    new_pool_size = 8 + len(body)
    new_pool = struct.pack("<HHI", RES_STRING_POOL_TYPE, cheader, new_pool_size) + body
    assert len(new_pool) == new_pool_size, (len(new_pool), new_pool_size)
    rest = data[8 + csize:]
    out_size = 8 + len(new_pool) + len(rest)
    out = struct.pack("<HHI", RES_XML_TYPE, rheader, out_size) + new_pool + rest
    assert len(out) == out_size, (len(out), out_size)
    return out, replaced


def patch_axml(data):
    """Return the patched binary AndroidManifest.xml bytes."""
    return patch_axml_report(data)[0]


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: fix_manifest.py <in.axml> <out.axml>", file=sys.stderr)
        return 2
    with open(sys.argv[1], "rb") as fh:
        data = fh.read()
    patched, replaced = patch_axml_report(data)
    with open(sys.argv[2], "wb") as fh:
        fh.write(patched)
    print("patched %d string(s); %d -> %d bytes" % (replaced, len(data), len(patched)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
