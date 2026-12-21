#!/usr/bin/env python3
"""Extra PairIP diagnostics: dump the libunity.so constructor crash site (pc 0x62d610)."""
from __future__ import annotations

import os
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

PC = 0x62D610
DISASM_LO = 0x62D000
DISASM_HI = 0x62DA00


def llvm_tool(name: str) -> str | None:
    home = os.environ.get("ANDROID_HOME", "")
    if home:
        cand = Path(home) / "ndk" / "27.2.12479018" / "toolchains" / "llvm" / "prebuilt" / "linux-x86_64" / "bin" / name
        if cand.is_file():
            return str(cand)
        for p in sorted(Path(home).glob("ndk/*/toolchains/llvm/prebuilt/linux-x86_64/bin/" + name)):
            return str(p)
    return None


def run_cmd(cmd: list[str], timeout: int = 420, limit: int = 200_000) -> str:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout)
        return (proc.stdout + proc.stderr)[:limit]
    except Exception as exc:
        return f"failed: {exc!r}"


def vaddr_to_offset(data: bytes, vaddr: int) -> int | None:
    if len(data) < 64 or data[:4] != b"\x7fELF":
        return None
    e_phoff = struct.unpack_from("<Q", data, 0x20)[0]
    e_phentsize = struct.unpack_from("<H", data, 0x36)[0]
    e_phnum = struct.unpack_from("<H", data, 0x38)[0]
    for i in range(e_phnum):
        off = e_phoff + i * e_phentsize
        if off + 56 > len(data):
            break
        p_type, _flags, p_offset, p_vaddr, _paddr, p_filesz, _memsz, _align = struct.unpack_from("<IIQQQQQQ", data, off)
        if p_type == 1 and p_vaddr <= vaddr < p_vaddr + p_filesz:
            return p_offset + (vaddr - p_vaddr)
    return None


def parse_init_array(text: str) -> list[int]:
    words: list[str] = []
    for line in text.splitlines():
        s = line.strip()
        if not s.startswith("0x"):
            continue
        for tok in s.split()[1:]:
            if len(tok) == 8 and all(ch in "0123456789abcdefABCDEF" for ch in tok):
                words.append(tok)
    values: list[int] = []
    for i in range(0, len(words) - 1, 2):
        lo = int(words[i], 16)
        hi = int(words[i + 1], 16)
        values.append(lo | (hi << 32))
    return values


def analyze_libunity(splits: Path, out_dir: Path) -> list[str]:
    lines: list[str] = []
    with tempfile.TemporaryDirectory(prefix="libunity-probe-") as tmp_dir:
        target = Path(tmp_dir) / "libunity.so"
        entry = None
        for apk in sorted(splits.glob("*.apk")):
            try:
                with zipfile.ZipFile(apk) as zf:
                    names = [n for n in zf.namelist() if n.endswith("/libunity.so")]
                    if not names:
                        continue
                    entry = f"{apk.name}:{names[0]}"
                    with zf.open(names[0]) as src, target.open("wb") as dst:
                        while True:
                            chunk = src.read(8 * 1024 * 1024)
                            if not chunk:
                                break
                            dst.write(chunk)
                break
            except zipfile.BadZipFile:
                continue
        if entry is None:
            lines.append(f"libunity.so not found in {splits}")
            return lines
        lines.append(f"extracted {entry} -> {target.stat().st_size} bytes")
        data = target.read_bytes()

        readelf = llvm_tool("llvm-readelf")
        objdump = llvm_tool("llvm-objdump")
        lines.append(f"readelf={readelf} objdump={objdump}")

        if readelf:
            lines.append("\n== readelf -S ==")
            lines.append(run_cmd([readelf, "-S", "-W", str(target)], limit=40_000))
            lines.append("\n== relocations mentioning ExecuteProgram/pairipcore ==")
            relocs = run_cmd([readelf, "-r", "-W", str(target)], timeout=600, limit=60_000_000)
            lines.extend(ln for ln in relocs.splitlines() if "ExecuteProgram" in ln or "pairipcore" in ln.lower())
            lines.append("\n== dynsym entries near crash / ExecuteProgram ==")
            syms = run_cmd([readelf, "-s", "-W", str(target)], limit=60_000_000)
            for ln in syms.splitlines():
                if "ExecuteProgram" in ln or " 000000000062d" in ln or " 000000000062c" in ln:
                    lines.append(ln)
            lines.append("\n== init_array ==")
            init_text = run_cmd([readelf, "-x", ".init_array", str(target)], limit=60_000_000)
            entries = parse_init_array(init_text)
            lines.append(f"init_array entries: {len(entries)}")
            lines.append("first 24: " + ", ".join(hex(v) for v in entries[:24]))
            near = [hex(v) for v in entries if abs(v - PC) < 0x10000]
            lines.append("entries within 64K of pc: " + ", ".join(near))
            lines.append("exact pc in init_array: " + str(PC in entries))

        off = vaddr_to_offset(data, PC)
        lines.append(f"\n== vaddr {PC:#x} -> file offset {off if off is None else hex(off)} ==")
        if off is not None:
            start = max(0, off - 48)
            chunk = data[start : off + 80]
            for i in range(0, len(chunk), 16):
                addr = PC - (off - start) + i
                row = chunk[i : i + 16]
                lines.append(f"{addr:#010x}: " + " ".join(f"{b:02x}" for b in row))

        if objdump:
            lines.append(f"\n== llvm-objdump -d {DISASM_LO:#x}..{DISASM_HI:#x} ==")
            lines.append(run_cmd([objdump, "-d", f"--start-address={DISASM_LO:#x}", f"--stop-address={DISASM_HI:#x}", str(target)], limit=250_000))
    return lines


def run(decoded: Path, work: Path, repo: Path) -> None:
    out_dir = repo / "diag" / "phone" / "patch" / "analysis"
    out_dir.mkdir(parents=True, exist_ok=True)
    try:
        lines = analyze_libunity(repo / "xapk-splits", out_dir)
    except Exception as exc:
        lines = [f"probe error: {exc!r}"]
    (out_dir / "libunity-probe.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("libunity-probe: " + "\n".join(lines[:40]), flush=True)


if __name__ == "__main__":
    run(Path("work-pairip/decoded"), Path("work-pairip"), Path.cwd())
