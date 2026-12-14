#!/usr/bin/env python3
"""Tap Play, accept prompts, wait for the game login UI.

The companion (com.ripoteam.launcher) downloads/installs/launches
Rec Room (com.AgainstGravity.RecRoom, a Unity app, so its UI is not
in the accessibility tree). This taps the real PLAY button if the
smoke test missed it, then polls the foreground package, the native
UI tree (installer / permission / VPN / settings prompts) and OCR of
the screen (in-game prompts and the login screen) for up to
--timeout-sec, then saves evidence/screenshot-game.png plus logcat
errors. It never taps Login/Sign-in controls: the goal is a
screenshot of that screen. Uses adb-shell (no adb binary on runner).
"""
import argparse
import csv
import io
import os
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

from adb_shell.adb_device import AdbDeviceTcp
from adb_shell.auth.sign_pythonrsa import PythonRSASigner

GAME = "com.AgainstGravity.RecRoom"
COMPANION = "com.ripoteam.launcher"
ACCEPT = [
    "install anyway", "install", "more details", "open", "launch",
    "while using the app", "allow", "only this time", "continue",
    "i agree", "agree", "accept", "confirm", "got it", "ok",
    "yes", "next", "retry", "download", "update", "done",
]
OCR_ACCEPT = ["accept", "agree", "continue", "confirm", "allow", "ok"]
LOGIN_WORDS = ["log in", "login", "sign in"]
LOADING_WORDS = ["downloading", "installing", "loading", "logging in",
                 "connecting", "updating", "please wait"]
BUSY_WORDS = ["downloading game", "installing game", "preparing", "launching game",
              "starting vpn", "%"]
STATUS_HINTS = ["failed", "downloading", "installing", "game",
                "tap play", "error", "vpn", "launch"]


def norm(text):
    return re.sub(r"[^a-z0-9 ]", " ", (text or "").lower()).strip()


class Adb:
    def __init__(self, host, port):
        self.host = host
        self.port = int(port)
        self.device = None

    def connect(self):
        signers = []
        key = os.environ.get("ADB_KEY", "/tmp/adbkey")
        if os.path.exists(key):
            with open(key) as handle:
                signers = [PythonRSASigner("", handle.read())]
        for _ in range(30):
            try:
                self.device = AdbDeviceTcp(self.host, self.port,
                                           default_transport_timeout_s=120)
                self.device.connect(rsa_keys=signers,
                                    auth_timeout_s=30)
                return True
            except Exception as exc:
                print("adb connect failed: %s" % exc, flush=True)
                time.sleep(2)
        return False

    def shell(self, cmd, timeout=60):
        try:
            out = self.device.shell(cmd, transport_timeout_s=timeout,
                                    read_timeout_s=timeout)
            if isinstance(out, bytes):
                return out.decode("utf-8", "replace")
            return out or ""
        except Exception as exc:
            print("adb shell failed (%s): %s" % (cmd[:60], exc),
                  flush=True)
            return ""

    def tap(self, x, y, label):
        print("TAP %s at %d,%d" % (label, x, y), flush=True)
        self.shell("input tap %d %d" % (x, y))

    def foreground(self):
        out = self.shell("dumpsys activity activities | grep -E "
                         "'topResumedActivity|mResumedActivity' | head -5")
        match = re.search(r"([A-Za-z0-9_.]+)/[A-Za-z0-9_.$]+", out)
        if match:
            return match.group(1)
        out = self.shell("dumpsys window windows | grep -E "
                         "'mCurrentFocus|mFocusedApp' | head -5")
        match = re.search(r"([A-Za-z0-9_.]+)/[A-Za-z0-9_.$]+", out)
        return match.group(1) if match else "unknown"

    def ui_nodes(self):
        self.shell("uiautomator dump /sdcard/window_dump.xml "
                   ">/dev/null 2>&1")
        xml = self.shell("cat /sdcard/window_dump.xml")
        nodes = []
        try:
            root = ET.fromstring(xml)
        except Exception:
            return nodes
        for node in root.iter("node"):
            bounds = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]",
                              node.get("bounds", ""))
            if not bounds:
                continue
            x1, y1, x2, y2 = (int(v) for v in bounds.groups())
            nodes.append({
                "text": node.get("text", ""),
                "desc": node.get("content-desc", ""),
                "class": node.get("class", ""),
                "clickable": node.get("clickable") == "true",
                "enabled": node.get("enabled") != "false",
                "checkable": node.get("checkable") == "true",
                "checked": node.get("checked") == "true",
                "cx": (x1 + x2) // 2, "cy": (y1 + y2) // 2,
            })
        return nodes

    def screenshot(self, path):
        try:
            self.shell("screencap -p /sdcard/game-shot.png")
            self.device.pull("/sdcard/game-shot.png", path)
            return os.path.exists(path) and os.path.getsize(path) > 0
        except Exception as exc:
            print("screencap failed: %s" % exc, flush=True)
            return False

    def game_installed(self):
        return "package:" in self.shell("pm path " + GAME)


def ocr_words(path):
    if not shutil.which("tesseract") or not os.path.exists(path):
        return "", []
    try:
        proc = subprocess.run(["tesseract", path, "stdout", "--psm", "11",
                               "tsv"], capture_output=True, text=True,
                              timeout=120)
    except Exception as exc:
        print("ocr failed: %s" % exc, flush=True)
        return "", []
    words = []
    for row in csv.DictReader(io.StringIO(proc.stdout), delimiter="\t",
                              quoting=csv.QUOTE_NONE):
        text = (row.get("text") or "").strip()
        if not text:
            continue
        try:
            conf = float(row.get("conf") or -1)
            left, top = int(row["left"]), int(row["top"])
            width, height = int(row["width"]), int(row["height"])
        except (TypeError, ValueError, KeyError):
            continue
        if conf < 30:
            continue
        words.append((norm(text), left + width // 2, top + height // 2))
    return " ".join(w[0] for w in words), words


def login_detected(foreground, combined):
    if foreground.lower() != GAME.lower():
        return False
    if any(word in combined for word in LOADING_WORDS):
        return False
    if any(word in combined for word in LOGIN_WORDS):
        return True
    return "username" in combined and "password" in combined


def status_of(ui_texts):
    hits = [t for t in ui_texts
            if any(h in t.lower() for h in STATUS_HINTS)]
    return " || ".join(hits)


def fallback_install(adb):
    print("FALLBACK INSTALL via shell unzip + pm", flush=True)
    base = "/sdcard/Android/data/com.ripoteam.launcher/files"
    cmds = [
        "ls -l " + base,
        "rm -rf /data/local/tmp/splits && mkdir -p /data/local/tmp/splits && unzip -o " + base + "/game.xapk -d /data/local/tmp/splits >/data/local/tmp/unzip.log 2>&1; echo unzip_exit=$?; tail -20 /data/local/tmp/unzip.log; ls -lh /data/local/tmp/splits",
        "mkdir -p /sdcard/Android/obb/com.AgainstGravity.RecRoom && cp /data/local/tmp/splits/*.obb /sdcard/Android/obb/com.AgainstGravity.RecRoom/ 2>/dev/null; echo obb_done; ls -lh /sdcard/Android/obb/com.AgainstGravity.RecRoom",
        "cmd package install-multiple -r -i com.android.vending /data/local/tmp/splits/*.apk; echo cmd_pm_exit=$?; pm path com.AgainstGravity.RecRoom || { SID=$(pm install-create -i com.android.vending -r | tr -cd '0-9'); echo session=$SID; for f in /data/local/tmp/splits/*.apk; do pm install-write -S $(stat -c%s $f) $SID $(basename $f) $f; done; pm install-commit $SID; echo commit_exit=$?; }",
    ]
    for cmd in cmds:
        out = adb.shell(cmd, timeout=900)
        print(out[-3000:], flush=True)
    print(adb.shell("pm set-installer com.AgainstGravity.RecRoom com.android.vending; echo set_installer_exit=$?; dumpsys package com.AgainstGravity.RecRoom | grep -i installer"), flush=True)
    return adb.game_installed()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--adb-host",
                        default=os.environ.get("ADB_HOST", "127.0.0.1"))
    parser.add_argument("--adb-port",
                        default=os.environ.get("ADB_PORT", "5555"))
    parser.add_argument("--evidence-dir", default="evidence")
    parser.add_argument("--timeout-sec", type=int, default=1500)
    args = parser.parse_args()
    os.makedirs(args.evidence_dir, exist_ok=True)
    adb = Adb(args.adb_host, args.adb_port)
    if not adb.connect():
        print("ERROR: adb device never came up", flush=True)
        return 2
    progress = os.path.join(args.evidence_dir, "game-progress.png")
    final = os.path.join(args.evidence_dir, "screenshot-game.png")
    start = time.time()
    deadline = start + args.timeout_sec
    last_tap = {}
    login_hits = 0
    play_taps = 0
    last_play_tap = 0
    fallback_tried = False
    reached = False
    foreground = "unknown"
    combined = ""
    ui_texts = []
    while time.time() < deadline:
        elapsed = int(time.time() - start)
        foreground = adb.foreground()
        nodes = adb.ui_nodes()
        ui_texts = [n["text"] or n["desc"] for n in nodes
                    if n["text"] or n["desc"]]
        adb.screenshot(progress)
        ocr_text, words = ocr_words(progress)
        combined = norm(" ".join(ui_texts)) + " " + ocr_text
        print("[%ds] foreground=%s installed=%s" % (
            elapsed, foreground, adb.game_installed()), flush=True)
        print("STATUS: %s" % status_of(ui_texts), flush=True)
        print("OCR: %s" % ocr_text[:300], flush=True)
        if login_detected(foreground, combined):
            login_hits += 1
            print("login UI candidate %d/2" % login_hits, flush=True)
            if login_hits >= 2:
                reached = True
                break
            time.sleep(10)
            continue
        login_hits = 0
        if ("invalid cen" in " ".join(ui_texts).lower() and not fallback_tried):
            fallback_tried = True
            if fallback_install(adb):
                print("fallback install ok; tap Play again", flush=True)
                last_play_tap = 0
                play_taps = 0
            continue
        if (play_taps >= 3
                and "failed" in " ".join(ui_texts).lower()):
            print("Play failed %d times; giving up early" % play_taps,
                  flush=True)
            break
        tapped = False
        if "allow from this source" in combined:
            for node in nodes:
                if node["checkable"] and not node["checked"]:
                    adb.tap(node["cx"], node["cy"], "allow-from-source")
                    time.sleep(2)
                    tapped = True
                    break
            adb.shell("input keyevent 4")
            time.sleep(5)
            continue
        if (foreground.lower() == COMPANION and play_taps < 4
                and time.time() - last_play_tap > 60
                and not any(w in " ".join(ui_texts).lower()
                            for w in BUSY_WORDS)):
            for node in nodes:
                if (node["enabled"]
                        and norm(node["text"] or node["desc"]) == "play"):
                    adb.tap(node["cx"], node["cy"], "PLAY")
                    play_taps += 1
                    last_play_tap = time.time()
                    tapped = True
                    break
        if not tapped and foreground.lower() != COMPANION:
            for label in ACCEPT:
                if time.time() - last_tap.get(label, 0) < 20:
                    continue
                for node in nodes:
                    if norm(node["text"] or node["desc"]) == label:
                        adb.tap(node["cx"], node["cy"], label)
                        last_tap[label] = time.time()
                        tapped = True
                        break
                if tapped:
                    break
        if not tapped and foreground.lower() == GAME.lower():
            for label in OCR_ACCEPT:
                if time.time() - last_tap.get("ocr:" + label, 0) < 30:
                    continue
                for word, cx, cy in words:
                    if word == label:
                        adb.tap(cx, cy, "ocr:" + label)
                        last_tap["ocr:" + label] = time.time()
                        tapped = True
                        break
                if tapped:
                    break
        if (not tapped and "launcher" in foreground.lower()
                and foreground.lower() != COMPANION
                and adb.game_installed()):
            print("relaunching game from launcher", flush=True)
            adb.shell("monkey -p %s -c android.intent.category.LAUNCHER 1"
                      % GAME)
            tapped = True
        time.sleep(8 if tapped else 15)
    time.sleep(3)
    foreground = adb.foreground()
    nodes = adb.ui_nodes()
    ui_texts = [n["text"] or n["desc"] for n in nodes
                if n["text"] or n["desc"]]
    adb.screenshot(final)
    if os.path.exists(final):
        shutil.copyfile(final, os.path.join(args.evidence_dir,
                                            "screenshot.png"))
    ocr_text, _ = ocr_words(final)
    combined = norm(" ".join(ui_texts)) + " " + ocr_text
    if not reached:
        reached = login_detected(foreground, combined)
    diag = adb.shell(
        "df -h /data /sdcard; "
        "ls -lhR /sdcard/Android/data/com.ripoteam.launcher "
        "2>/dev/null | head -60; "
        "getprop net.dns1; getprop net.dns2; "
        "ping -c 1 -W 3 8.8.8.8; ping -c 1 -W 3 github.com",
        timeout=90)
    with open(os.path.join(args.evidence_dir, "diagnostics.txt"),
              "w") as fh:
        fh.write(diag)
    print("DIAGNOSTICS:\n%s" % diag, flush=True)
    logcat = adb.shell("logcat -d -v threadtime", timeout=120)
    with open(os.path.join(args.evidence_dir, "logcat-game.txt"), "w") as fh:
        fh.write(logcat)
    errors = [line for line in logcat.splitlines()
              if re.search(r"\s[EF]\s|FATAL EXCEPTION|AndroidRuntime",
                           line)]
    with open(os.path.join(args.evidence_dir, "logcat-errors.txt"),
              "w") as fh:
        fh.write("\n".join(errors[-300:]) + "\n")
    status = "LOGIN_SCREEN_REACHED" if reached else "LOGIN_NOT_REACHED"
    with open(os.path.join(args.evidence_dir, "game-result.txt"), "w") as fh:
        fh.write("%s\nforeground=%s\nelapsed_sec=%d\nplay_taps=%d\n"
                 "status=%s\nui_text=%s\nocr_text=%s\n"
                 "logcat_error_lines=%d\n" % (
                     status, foreground, int(time.time() - start),
                     play_taps, status_of(ui_texts),
                     " | ".join(ui_texts), ocr_text, len(errors)))
    print(status, "foreground=" + foreground, flush=True)
    print("STATUS: %s" % status_of(ui_texts), flush=True)
    print("final OCR:", ocr_text[:1000], flush=True)
    print("logcat errors (%d lines), last 50:" % len(errors), flush=True)
    print("\n".join(errors[-50:]), flush=True)
    return 0 if reached else 2


if __name__ == "__main__":
    sys.exit(main())
