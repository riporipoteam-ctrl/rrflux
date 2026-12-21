#!/usr/bin/env python3
"""PairIP layout diagnostics: libunity.so encrypted text + libpairipcore init."""
from __future__ import annotations

import math
import os
import re
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path


def llvm_tool(name: str) -> str | None:
    home = os.environ.get("ANDROID_HOME", "")
    if home:
        cand = Path(home) / "ndk" / "27.2.12479018" / "toolchains" / "llvm" / "prebuilt" / "linux-x86_64" / "bin" / name
        if cand.is_file():
            return str(cand)
        for p in sorted(Path(home).glob("ndk/*/toolchains/llvm/prebuilt/linux-x86_64/bin/" + name)):
            return str(p)
    return None


def run_cmd(cmd: list[str], timeout: int = 600, limit: int = 400_000) -> str:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout)
        return (proc.stdout + proc.stderr)[:limit]
    except Exception as exc:
        return f"failed: {exc!r}"


def parse_phdrs(data: bytes) -> list[dict[str, int]]:
    if len(data) < 64 or data[:4] != b"\x7fELF":
        return []
    e_phoff = struct.unpack_from("<Q", data, 0x20)[0]
    e_phentsize = struct.unpack_from("<H", data, 0x36)[0]
    e_phnum = struct.unpack_from("<H", data, 0x38)[0]
    out = []
    for i in range(e_phnum):
        off = e_phoff + i * e_phentsize
        if off + 56 > len(data):
            break
        p_type, p_flags, p_offset, p_vaddr, p_paddr, p_filesz, p_memsz, p_align = struct.unpack_from("<IIQQQQQQ", data, off)
        out.append(dict(type=p_type, flags=p_flags, offset=p_offset, vaddr=p_vaddr, filesz=p_filesz, memsz=p_memsz))
    return out


def v2o(ph: list[dict[str, int]], vaddr: int) -> int | None:
    for p in ph:
        if p["type"] == 1 and p["vaddr"] <= vaddr < p["vaddr"] + p["filesz"]:
            return p["offset"] + (vaddr - p["vaddr"])
    return None


def o2v(ph: list[dict[str, int]], off: int) -> int | None:
    for p in ph:
        if p["type"] == 1 and p["offset"] <= off < p["offset"] + p["filesz"]:
            return p["vaddr"] + (off - p["offset"])
    return None


def entropy(block: bytes) -> float:
    if not block:
        return 0.0
    counts = [0] * 256
    for b in block:
        counts[b] += 1
    n = len(block)
    h = 0.0
    for c in counts:
        if c:
            p = c / n
            h -= p * math.log2(p)
    return h


def parse_relative(text: str, lo: int, hi: int) -> dict[int, int]:
    out: dict[int, int] = {}
    for line in text.splitlines():
        m = re.match(r"^\s*([0-9a-f]{16})\s+[0-9a-f]{16}\s+R_AARCH64_RELATIVE\s+([0-9a-fA-F]+)\s*$", line)
        if m:
            off = int(m.group(1), 16)
            if lo <= off < hi:
                out[off] = int(m.group(2), 16)
    return out


def section_info(readelf: str, path: Path, name: str) -> tuple[int, int] | None:
    text = run_cmd([readelf, "-S", "-W", str(path)], limit=200_000)
    for line in text.splitlines():
        if re.search(r"\]\s+" + re.escape(name) + r"\s", line):
            parts = line.split()
            idx = parts.index("INIT_ARRAY") if "INIT_ARRAY" in parts else None
            if idx is not None and idx + 2 < len(parts):
                return int(parts[idx + 1], 16), int(parts[idx + 2], 16)
    return None


def extract_so(splits: Path, suffix: str, out: Path) -> str | None:
    for apk in sorted(splits.glob("*.apk")):
        try:
            with zipfile.ZipFile(apk) as zf:
                names = [n for n in zf.namelist() if n.endswith(suffix)]
                if not names:
                    continue
                with zf.open(names[0]) as src, out.open("wb") as dst:
                    while True:
                        since = src.read(8 * 1024 * 1024)
                        if not since:
                            break
                        dst.write(since)
                return f"{apk.name}:{names[0]}"
        except zipfile.BadZipFile:
            continue
    return None


def printable_strings(data: bytes, lo: int, hi: int, minlen: int = 6, cap: int = 80) -> list[str]:
    out: list[str] = []
    chunk = data[lo:hi]
    cur = bytearray()
    for b in chunk:
        if 32 <= b < 127:
            cur.append(b)
        else:
            if len(cur) >= minlen:
                out.append(cur.decode("ascii", "replace"))
                if len(out) >= cap:
                    return out
            cur.clear()
    if len(cur) >= minlen and len(out) < cap:
        out.append(cur.decode("ascii", "replace"))
    return out


def analyze_libunity(splits: Path, objdump: str | None, readelf: str | None) -> list[str]:
    lines: list[str] = []
    with tempfile.TemporaryDirectory(prefix="pairip-probe-") as tmp:
        lib = Path(tmp) / "libunity.so"
        entry = extract_so(splits, "/libunity.so", lib)
        if entry is None:
            return ["libunity.so not found in splits"]
        data = lib.read_bytes()
        ph = parse_phdrs(data)
        lines.append(f"libunity: {entry} size={len(data)}")
        if readelf:
            lines.append("== readelf -l -W ==")
            lines.append(run_cmd([readelf, "-l", "-W", str(lib)], limit=40_000))
            lines.append("== readelf -d -W ==")
            lines.append(run_cmd([readelf, "-d", "-W", str(lib)], limit=20_000))

        init_addr = None
        dyn = run_cmd([readelf, "-d", str(lib)], limit=20_000) if readelf else ""
        m = re.search(r"\(INIT\)\s+(0x[0-9a-f]+)", dyn)
        if m:
            init_addr = int(m.group(1), 16)
        lines.append(f"DT_INIT={hex(init_addr) if init_addr else None}")
        if init_addr:
            off = v2o(ph, init_addr)
            lines.append(f"DT_INIT file offset={hex(off) if off is not None else None}")
            if off is not None and 0 <= off < len(data):
                start = max(0, off - 48)
                chunk = data[start : off + 160]
                for i in range(0, len(chunk), 16):
                    addr = init_addr - (off - start) + i
                    lines.append(f"{addr:#012x}: " + " ".join(f"{b:02x}" for b in chunk[i : i + 16]))
            if objdump:
                lines.append("-- disasm around DT_INIT --")
                lines.append(run_cmd([objdump, "-d", f"--start-address={init_addr - 0x40:#x}", f"--stop-address={init_addr + 0x220:#x}", str(lib)], limit=80_000))

        relocs = run_cmd([readelf, "-r", "-W", str(lib)], timeout=900, limit=80_000_000) if readelf else ""
        ia = section_info(readelf, lib, ".init_array") if readelf else None
        lines.append(f"init_array section: {ia}")
        if ia:
            rel = parse_relative(relocs, ia[0], ia[0] + ia[1])
            targets = [rel[k] for k in sorted(rel)]
            lines.append(f"init_array entries resolved: {len(targets)}")
            lines.append("targets: " + ", ".join(hex(t) for t in targets))
            near = [t for t in targets if abs(t - 0x62D610) < 0x4000]
            lines.append("targets near 0x62d610: " + ", ".join(hex(t) for t in near))
            if near and objdump:
                t = min(near, key=lambda x: abs(x - 0x62D610))
                lines.append(f"-- disasm init_array target {t:#x} --")
                lines.append(run_cmd([objdump, "-d", f"--start-address={t:#x}", f"--stop-address={t + 0x180:#x}", str(lib)], limit=80_000))

        text_off = v2o(ph, 0x62C620)
        text_len = 0x128D248
        lines.append(f"text vaddr 0x62c620 file_off={hex(text_off) if text_off is not None else None} len={hex(text_len)}")
        if text_off is not None:
            blocks = []
            n = 0x10000
            for i in range(0, text_len, n):
                h = entropy(data[text_off + i : text_off + min(i + n, text_len)])
                blocks.append(f"{0x62C620 + i:#x}:{h:.2f}")
            lines.append("text entropy (64K blocks): " + ", ".join(blocks))

        big = [p for p in ph if p["type"] == 1 and p["offset"] >= 0x1900000]
        for p in big:
            lines.append(f"tail LOAD seg: off={hex(p['offset'])} vaddr={hex(p['vaddr'])} filesz={hex(p['filesz'])} flags={p['flags']}")
            lines.append("first bytes: " + data[p["offset"] : p["offset"] + 64].hex())
            lines.append("strings in seg: " + " | ".join(printable_strings(data, p["offset"], min(len(data), p["offset"] + p["filesz"]), 6, 80)))

        lines.append("strings in file tail 0x19584e8..0x1a64000: " + " | ".join(printable_strings(data, 0x19584E8, min(len(data), 0x1A64000), 8, 80)))
        lines.append("bytes near 0x1a64000: " + data[0x1A63F00 : 0x1A64020].hex())
    return lines


def analyze_pairipcore(splits: Path, objdump: str | None, readelf: str | None) -> list[str]:
    lines: list[str] = []
    with tempfile.TemporaryDirectory(prefix="pairip-core-probe-") as tmp:
        lib = Path(tmp) / "libpairipcore.so"
        entry = extract_so(splits, "/libpairipcore.so", lib)
        if entry is None:
            return ["libpairipcore.so not found in splits"]
        data = lib.read_bytes()
        lines.append(f"libpairipcore: {entry} size={len(data)}")
        if readelf:
            lines.append("== readelf -l -W ==")
            lines.append(run_cmd([readelf, "-l", "-W", str(lib)], limit=30_000))
            lines.append("== readelf -d -W ==")
            lines.append(run_cmd([readelf, "-d", "-W", str(lib)], limit=20_000))
            relocs = run_cmd([readelf, "-r", "-W", str(lib)], limit=20_000_000)
            ia = section_info(readelf, lib, ".init_array")
            lines.append(f"init_array section: {ia}")
            if ia:
                rel = parse_relative(relocs, ia[0], ia[0] + ia[1])
                targets = [rel[k] for k in sorted(rel)]
                lines.append(f"init_array targets ({len(targets)}): " + ", ".join(hex(t) for t in targets))
                if objdump:
                    for t in targets:
                        lines.append(f"-- disasm init target {t:#x} --")
                        lines.append(run_cmd([objdump, "-d", f"--start-address={t:#x}", f"--stop-address={t + 0x140:#x}", str(lib)], limit=40_000))
            lines.append("== strings with so/pairip paths ==")
            hits = []
            for s in printable_strings(data, 0, len(data), 5, 100000):
                sl = s.lower()
                if ".so" in sl or "pairip" in sl or "/data/" in sl or "/proc" in sl or "apk" in sl:
                    hits.append(s)
            lines.append(" | ".join(hits[:60]))
    return lines


def run(decoded: Path, work: Path, repo: Path) -> None:
    out_dir = repo / "diag" / "phone" / "patch" / "analysis"
    out_dir.mkdir(parents=True, exist_ok=True)
    readelf = llvm_tool("llvm-readelf")
    objdump = llvm_tool("llvm-objdump")
    splits = repo / "xapk-splits"
    try:
        u = analyze_libunity(splits, objdump, readelf)
    except Exception as exc:
        u = [f"libunity probe error: {exc!r}"]
    (out_dir / "libunity-layout.txt").write_text("\n".join(u) + "\n", encoding="utf-8")
    try:
        c = analyze_pairipcore(splits, objdump, readelf)
    except Exception as exc:
        c = [f"pairipcore probe error: {exc!r}"]
    (out_dir / "libpairipcore-init.txt").write_text("\n".join(c) + "\n", encoding="utf-8")
    print("pairip layout probe: libunity lines=%d pairipcore lines=%d" % (len(u), len(c)), flush=True)
    print("\n".join(u[:30]), flush=True)


if __name__ == "__main__":
    run(Path("work-pairip/decoded"), Path("work-pairip"), Path.cwd())
