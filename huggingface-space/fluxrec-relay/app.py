"""Flux Rec cloud relay — Tachyon (UDP 7777) behind a free Pinggy UDP tunnel.

Hugging Face Spaces only allow outbound TCP 80/443/8080, so the playit agent (UDP) can't
run here. Pinggy carries UDP inside an outbound TLS connection on 443 and hands back a
public `host:port`. A free Pinggy tunnel lives at most 60 minutes and its port changes on
every reconnect, so a supervisor loop here (rolling, overlapping tunnels — see ROTATE_SECONDS):

  1. keeps TachyonServer running (restarts it if it exits or stops answering),
  2. proves Tachyon answers a LiteNetLib ConnectRequest on 127.0.0.1:7777,
  3. opens the Pinggy UDP tunnel, resolves its hostname to an IPv4 literal (the 2026
     client runs IPAddress.Parse on the address), tries the same probe through the
     public address (HF usually blocks outbound UDP, so this is best-effort),
  4. registers the address with the match worker (Ed25519-signed POST /relay/tachyon),
     heartbeats it every minute; a fresh tunnel is opened every 30 min while the old one
     still runs, so new joins always get the newest tunnel and there is no gap at expiry.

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


# Rolling tunnels. A free Pinggy tunnel dies at 60 minutes and everyone connected through it
# is dropped. Free tunnels CAN overlap (two concurrent anonymous UDP tunnels from one host were
# verified to work), and every tunnel forwards to the SAME Tachyon process, so players who
# joined through different tunnels still share rooms. So instead of one tunnel at a time:
#   * a new tunnel is opened every ROTATE_SECONDS (default 30 min) while the previous one is
#     still alive, and the NEWEST tunnel is what match hands to new joins;
#   * older tunnels are left running until Pinggy closes them, so nobody is moved early.
# Effect: a player always joins on a tunnel with >= 60 - ROTATE minutes left (30+ min instead
# of "maybe 1 minute"), and there is no gap with no registered address when a tunnel expires.
# If Pinggy ever refuses the overlapping tunnel we fall back to one-at-a-time (old behaviour).
ROTATE_SECONDS = int(os.environ.get("TUNNEL_ROTATE_SECONDS", "1800"))
MAX_TUNNELS = max(1, int(os.environ.get("TUNNEL_MAX_CONCURRENT", "2")))
TUNNELS: list[dict] = []
_overlap_refused_until = 0.0
_withdrawn = True


def _udp_url(tunnel) -> str:
    urls = list(tunnel.urls or [])
    udp = [u for u in urls if u.lower().startswith("udp://")] or urls
    return udp[0] if udp else ""


def open_tunnel() -> dict | None:
    import pinggy

    tunnel = pinggy.start_tunnel(forwardto=f"127.0.0.1:{TACHYON_PORT}", type="udp")
    try:
        url = _udp_url(tunnel)
        if not url:
            raise RuntimeError(f"tunnel gave no url: {tunnel.urls}")
        host, port = parse_udp_url(url)
        ip = resolve_ipv4(host)
    except Exception:
        stop_tunnel(tunnel)
        raise
    STATUS["tunnels"] += 1
    public_ok = lnl_probe(ip, port, 4.0)
    t = {"tunnel": tunnel, "url": url, "host": host, "ip": ip, "port": port,
         "hostPort": f"{ip}:{port}", "opened": time.time(),
         "verified": "public" if public_ok else "local+tunnel"}
    log(f"tunnel up: {url} -> {t['hostPort']} (public probe {'answered' if public_ok else 'no answer; local probe passed'})")
    return t


def prune_tunnels() -> None:
    for t in list(TUNNELS):
        reason = ""
        try:
            if not t["tunnel"].is_active():
                reason = "closed (free tunnels last 60 min)"
            else:
                cur = _udp_url(t["tunnel"])
                if cur and cur != t["url"]:
                    reason = f"url changed to {cur}"
                else:
                    try:
                        ip_now = resolve_ipv4(t["host"])
                    except OSError:
                        ip_now = t["ip"]
                    if ip_now != t["ip"]:
                        reason = f"host now resolves to {ip_now}"
        except Exception as e:
            reason = f"check failed: {e}"
        if reason:
            age = int((time.time() - t["opened"]) / 60)
            log(f"tunnel {t['hostPort']} retired after {age} min: {reason}")
            TUNNELS.remove(t)
            stop_tunnel(t["tunnel"])


def register_newest() -> None:
    global _withdrawn
    t = TUNNELS[-1]
    code, text = relay_call("POST", {"hostPort": t["hostPort"], "publicHost": t["host"], "verified": t["verified"]})
    if code != 200:
        log(f"register/heartbeat {t['hostPort']} HTTP {code}: {text}")
        return
    _withdrawn = False
    if STATUS.get("hostPort") != t["hostPort"]:
        STATUS["registeredAt"] = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime())
        log(f"registered {t['hostPort']} with match ({t['verified']}); {len(TUNNELS)} tunnel(s) open")
    STATUS.update(phase="live", hostPort=t["hostPort"], publicHost=t["host"], verified=t["verified"],
                  lastHeartbeat=time.strftime("%H:%M:%S UTC", time.gmtime()),
                  open=[x["hostPort"] for x in TUNNELS])


def withdraw() -> None:
    global _withdrawn
    if _withdrawn:
        return
    code, _ = relay_call("DELETE", None)
    log(f"withdrew address (HTTP {code})")
    _withdrawn = code == 200
    STATUS.update(hostPort="", verified="", open=[])


def supervise_once() -> None:
    global _overlap_refused_until
    STATUS["phase"] = "checking tachyon" if not TUNNELS else STATUS.get("phase", "live")
    if not ensure_local_tachyon():
        # Never leave an address registered for a server that does not answer.
        STATUS["phase"] = "tachyon not answering"
        withdraw()
        return
    prune_tunnels()

    now = time.time()
    newest_age = now - TUNNELS[-1]["opened"] if TUNNELS else None
    want_new = not TUNNELS or (
        newest_age >= ROTATE_SECONDS and len(TUNNELS) < MAX_TUNNELS and now >= _overlap_refused_until
    )
    if want_new:
        overlapping = bool(TUNNELS)
        try:
            STATUS["phase"] = "opening tunnel" + (" (overlap)" if overlapping else "")
            t = open_tunnel()
            if not ensure_local_tachyon():
                stop_tunnel(t["tunnel"])
                raise RuntimeError("tachyon stopped answering before registration")
            TUNNELS.append(t)
        except Exception as e:
            log(f"open tunnel failed{' (overlap)' if overlapping else ''}: {e}")
            if overlapping:
                # Pinggy refused a second concurrent tunnel: don't retry until this one dies.
                _overlap_refused_until = now + 3600
    if TUNNELS:
        register_newest()
    else:
        STATUS["phase"] = "no tunnel"
        withdraw()


def supervisor() -> None:
    while True:
        try:
            supervise_once()
        except Exception as e:
            STATUS["phase"] = f"error: {e}"[:200]
            log(f"supervisor error: {e}")
            traceback.print_exc()
        time.sleep(HEARTBEAT_SECONDS if TUNNELS else 10)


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
