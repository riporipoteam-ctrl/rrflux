"""Flux Rec cloud relay — Tachyon (UDP 7777) behind a free Pinggy UDP tunnel.

Hugging Face Spaces only allow outbound TCP 80/443/8080, so the playit agent (UDP) can't
run here. Pinggy carries UDP inside an outbound TLS connection on 443 and hands back a
public `host:port`. A free Pinggy tunnel lives at most 60 minutes and its port changes on
every reconnect, so a supervisor loop here:

  1. keeps TachyonServer running (restarts it if it exits or stops answering),
  2. proves Tachyon answers a LiteNetLib ConnectRequest on 127.0.0.1:7777,
  3. opens the Pinggy UDP tunnel, resolves its hostname to an IPv4 literal (the 2026
     client runs IPAddress.Parse on the address), tries the same probe through the
     public address (HF usually blocks outbound UDP, so this is best-effort),
  4. registers the address with the match worker (Ed25519-signed POST /relay/tachyon),
     heartbeats it every minute, and withdraws it when the tunnel dies, then reopens.

Space secrets: TACHYON_SERVER_KEY_B64 (server RSA keypair, never regenerated),
TACHYON_RELAY_SIGNING_KEY (Ed25519 private key, base64 raw 32 bytes),
optional TACHYON_PRESENCE_BASE / TACHYON_DATASET / MATCH_BASE.
"""
from __future__ import annotations

import base64
import json
import os
import random
import socket
import stat
import struct
import subprocess
import threading
import time
import traceback
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

import gradio as gr

try:
    import spaces

    _HAS_SPACES = True
except ImportError:  # local runs
    spaces = None
    _HAS_SPACES = False

ROOT = Path(__file__).resolve().parent
STATE = ROOT / "state"
TACHYON_PORT = int(os.environ.get("TACHYON_PORT", "7777"))
MATCH_BASE = os.environ.get(
    "MATCH_BASE", os.environ.get("TACHYON_PRESENCE_BASE", "https://match.ripo-ripoteam.workers.dev")
).rstrip("/")
HEARTBEAT_SECONDS = 60

LOG: deque[str] = deque(maxlen=60)
STATUS: dict = {"phase": "booting", "hostPort": "", "publicHost": "", "verified": "", "registeredAt": "", "lastHeartbeat": "", "tunnels": 0}


def log(msg: str) -> None:
    line = f"{time.strftime('%H:%M:%S', time.gmtime())} {msg}"
    LOG.append(line)
    print(line, flush=True)


# ---------------------------------------------------------------- Tachyon process

def tachyon_url() -> str:
    custom = os.environ.get("TACHYON_DATASET_URL", "").strip()
    if custom:
        return custom
    ds = os.environ.get("TACHYON_DATASET", "riponoob/fluxrec-tachyon-linux")
    return f"https://huggingface.co/datasets/{ds}/resolve/main/TachyonServer"


def _download(url: str, dest: Path) -> None:
    if dest.is_file() and dest.stat().st_size > 0:
        return
    tmp = dest.with_suffix(".part")
    urllib.request.urlretrieve(url, tmp)
    tmp.rename(dest)
    dest.chmod(dest.stat().st_mode | stat.S_IEXEC)


_tachyon: subprocess.Popen | None = None


def start_tachyon() -> None:
    global _tachyon
    if _tachyon is not None and _tachyon.poll() is None:
        _tachyon.kill()
        _tachyon.wait(timeout=10)
    env = os.environ.copy()
    env["TACHYON_PRESENCE_BASE"] = os.environ.get("TACHYON_PRESENCE_BASE", MATCH_BASE)
    env["TACHYON_CONSOLE_ONLY"] = "1"
    env["DOTNET_BUNDLE_EXTRACT_BASE_DIR"] = str(STATE / "dotnet-extract")
    # Tachyon's log goes to the container log (HF "Logs" tab / logs API) so relay
    # problems can be diagnosed without shell access to the Space.
    _tachyon = subprocess.Popen(
        [str(ROOT / "TachyonServer"), "--key-dir", str(STATE), "--port", str(TACHYON_PORT)],
        env=env,
    )
    log(f"TachyonServer started (pid {_tachyon.pid}) on udp {TACHYON_PORT}")


def tachyon_alive() -> bool:
    return _tachyon is not None and _tachyon.poll() is None


# ---------------------------------------------------------------- LiteNetLib probe

def lnl_probe(ip: str, port: int, timeout: float = 3.0) -> bool:
    """Send a LiteNetLib 1.3 ConnectRequest (with the Rec Room 0x11 plaintext trailer) and
    wait for a ConnectAccept. Tachyon accepts every request, so an accept proves the server
    process, its socket, and its packet layer are all alive. Disconnects cleanly after."""
    ticks = int(time.time() * 10_000_000) + 621_355_968_000_000_000  # .NET DateTime ticks
    peer_id = random.randint(1, 2**31 - 1)
    sockaddr = struct.pack("<H", 2) + struct.pack(">H", port) + socket.inet_aton(ip) + bytes(8)
    request = bytes([5]) + struct.pack("<iqi", 13, ticks, peer_id) + bytes([len(sockaddr)]) + sockaddr + b"\x01\x00" + b"\x11"
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(0.5)
    deadline = time.time() + timeout
    try:
        while time.time() < deadline:
            try:
                s.sendto(request, (ip, port))
            except OSError:
                return False
            end = min(deadline, time.time() + 1.0)
            while time.time() < end:
                try:
                    data, _ = s.recvfrom(2048)
                except socket.timeout:
                    continue
                except OSError:
                    return False
                if data and data[-1] == 0x11 and (data[0] & 0x1F) == 6:
                    try:
                        s.sendto(bytes([7 | (data[0] & 0x60)]) + struct.pack("<q", ticks) + b"\x11", (ip, port))
                    except OSError:
                        pass
                    return True
        return False
    finally:
        s.close()


# ---------------------------------------------------------------- match worker registration

_signing_key = None


def signing_key():
    global _signing_key
    if _signing_key is None:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        raw = base64.b64decode(os.environ["TACHYON_RELAY_SIGNING_KEY"].strip())
        _signing_key = Ed25519PrivateKey.from_private_bytes(raw)
    return _signing_key


def relay_call(method: str, payload: dict | None) -> tuple[int, str]:
    body = json.dumps(payload, separators=(",", ":")) if payload is not None else ""
    ts = str(int(time.time()))
    sig = signing_key().sign(f"{method}\n/relay/tachyon\n{ts}\n{body}".encode())
    req = urllib.request.Request(
        f"{MATCH_BASE}/relay/tachyon",
        data=body.encode() if body else None,
        method=method,
        headers={
            "Content-Type": "application/json",
            "User-Agent": "fluxrec-relay/1",
            "X-Relay-Timestamp": ts,
            "X-Relay-Signature": base64.b64encode(sig).decode(),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return res.status, res.read().decode(errors="replace")[:300]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")[:300]
    except Exception as e:  # network
        return 0, str(e)[:300]


# ---------------------------------------------------------------- tunnel supervisor

def resolve_ipv4(host: str) -> str:
    infos = socket.getaddrinfo(host, None, socket.AF_INET, socket.SOCK_DGRAM)
    return infos[0][4][0]


def parse_udp_url(url: str) -> tuple[str, int]:
    rest = url.split("://", 1)[-1].strip().rstrip("/")
    host, port = rest.rsplit(":", 1)
    return host, int(port)


def stop_tunnel(tunnel) -> None:
    if tunnel is None:
        return
    t = threading.Thread(target=lambda: tunnel.stop(), daemon=True)
    t.start()
    t.join(timeout=15)


def ensure_local_tachyon() -> bool:
    if not tachyon_alive():
        log("TachyonServer is not running — starting it")
        start_tachyon()
        time.sleep(4)
    for _ in range(5):
        if lnl_probe("127.0.0.1", TACHYON_PORT, 3.0):
            return True
        time.sleep(2)
    log("TachyonServer does not answer on 127.0.0.1 — restarting it")
    start_tachyon()
    time.sleep(5)
    return lnl_probe("127.0.0.1", TACHYON_PORT, 4.0)


def tunnel_cycle() -> None:
    import pinggy

    STATUS["phase"] = "checking tachyon"
    if not ensure_local_tachyon():
        STATUS["phase"] = "tachyon not answering"
        time.sleep(15)
        return

    STATUS["phase"] = "opening tunnel"
    tunnel = pinggy.start_tunnel(forwardto=f"127.0.0.1:{TACHYON_PORT}", type="udp")
    try:
        urls = list(tunnel.urls or [])
        udp = [u for u in urls if u.lower().startswith("udp://")] or urls
        if not udp:
            raise RuntimeError(f"tunnel gave no url: {urls}")
        host, port = parse_udp_url(udp[0])
        ip = resolve_ipv4(host)
        host_port = f"{ip}:{port}"
        STATUS["tunnels"] += 1
        log(f"tunnel up: {udp[0]} -> {host_port}")

        public_ok = lnl_probe(ip, port, 4.0)
        verified = "public" if public_ok else "local+tunnel"
        log(f"probe through public address: {'answered' if public_ok else 'no answer (HF blocks outbound UDP; local probe passed)'}")
        if not ensure_local_tachyon():
            raise RuntimeError("tachyon stopped answering before registration")

        code, text = relay_call("POST", {"hostPort": host_port, "publicHost": host, "verified": verified})
        if code != 200:
            raise RuntimeError(f"register failed: HTTP {code} {text}")
        STATUS.update(phase="live", hostPort=host_port, publicHost=host, verified=verified,
                      registeredAt=time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()))
        log(f"registered {host_port} with match ({verified})")

        local_failures = 0
        while True:
            time.sleep(HEARTBEAT_SECONDS)
            if not tunnel.is_active():
                log("tunnel closed (free tunnels last 60 min) — reopening")
                break
            current = [u for u in (tunnel.urls or []) if u.lower().startswith("udp://")]
            if current and current[0] != udp[0]:
                log(f"tunnel url changed to {current[0]} — re-registering")
                break
            if not tachyon_alive():
                log("TachyonServer exited — restarting")
                break
            if lnl_probe("127.0.0.1", TACHYON_PORT, 3.0):
                local_failures = 0
            else:
                local_failures += 1
                log(f"local probe failed ({local_failures})")
                if local_failures >= 2:
                    break
                continue
            try:
                ip_now = resolve_ipv4(host)
            except OSError:
                ip_now = ip
            if ip_now != ip:
                log(f"tunnel host now resolves to {ip_now} — re-registering")
                break
            code, text = relay_call("POST", {"hostPort": host_port, "publicHost": host, "verified": verified})
            STATUS["lastHeartbeat"] = time.strftime("%H:%M:%S UTC", time.gmtime())
            if code != 200:
                log(f"heartbeat HTTP {code}: {text}")
    finally:
        STATUS["phase"] = "withdrawing"
        code, _ = relay_call("DELETE", None)
        log(f"withdrew address (HTTP {code})")
        STATUS.update(hostPort="", verified="")
        stop_tunnel(tunnel)


def supervisor() -> None:
    while True:
        try:
            tunnel_cycle()
        except Exception as e:
            STATUS["phase"] = f"error: {e}"[:200]
            log(f"cycle error: {e}")
            traceback.print_exc()
            time.sleep(10)
        time.sleep(2)


def boot() -> str:
    key_b64 = os.environ.get("TACHYON_SERVER_KEY_B64", "")
    if not key_b64 or not os.environ.get("TACHYON_RELAY_SIGNING_KEY", "").strip():
        return "missing secrets (TACHYON_SERVER_KEY_B64, TACHYON_RELAY_SIGNING_KEY)"
    STATE.mkdir(exist_ok=True)
    (STATE / "server-key.xml").write_bytes(base64.b64decode(key_b64))
    os.chmod(STATE / "server-key.xml", 0o600)
    _download(tachyon_url(), ROOT / "TachyonServer")
    start_tachyon()
    time.sleep(3)
    threading.Thread(target=supervisor, name="relay-supervisor", daemon=True).start()
    return "cloud relay supervisor started (Tachyon + Pinggy UDP)"


def _status_text() -> str:
    lines = [MSG, json.dumps(STATUS, indent=1), "", *list(LOG)[-25:]]
    return "\n".join(lines)


if _HAS_SPACES:

    @spaces.GPU(duration=60)
    def status_gpu() -> str:
        return _status_text()

    _poll = status_gpu
else:
    _poll = _status_text

MSG = boot()
log(MSG)


def _status_plain() -> str:
    return _status_text()


with gr.Blocks(title="Flux Rec relay") as demo:
    gr.Markdown("**Flux Rec relay** — Tachyon room server behind a Pinggy UDP tunnel; address registered with match.")
    st = gr.Textbox(value=MSG, label="status", lines=30)
    btn = gr.Button("Refresh")
    btn.click(_status_plain, outputs=st)
    demo.load(_status_plain, outputs=st)

demo.launch(server_name="0.0.0.0", server_port=7860)
