#!/usr/bin/env python3
"""Install FluxRec-Installer.apk on ARM64 Android 14, launch it,
tap Play if it appears, and capture screenshot + logcat evidence.

Uses adb-shell (direct ADB protocol over TCP) instead of the adb
binary, whose daemon hangs on some ARM runners.
"""
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

from adb_shell.adb_device import AdbDeviceTcp
from adb_shell.auth.keygen import keygen
from adb_shell.auth.sign_pythonrsa import PythonRSASigner

HOST = os.environ.get("ADB_HOST", "127.0.0.1")
PORT = int(os.environ.get("ADB_PORT", "5555"))
RELEASE_TAG = os.environ.get("RELEASE_TAG", "fluxrec-android-installer")
ASSET = os.environ.get("ASSET", "FluxRec-Installer.apk")
TAP_PLAY = os.environ.get("TAP_PLAY", "true") == "true"
WAIT_AFTER_PLAY = int(float(os.environ.get("WAIT_AFTER_PLAY", "90")))
EVIDENCE = Path("evidence")
EVIDENCE.mkdir(exist_ok=True)


def connect(timeout_s=30):
    key_path = Path("/tmp/adbkey")
    if not key_path.exists():
        keygen(str(key_path))
    signer = PythonRSASigner.FromRSAKeyPath(str(key_path))
    device = AdbDeviceTcp(HOST, PORT, default_transport_timeout_s=timeout_s)
    device.connect(rsa_keys=[signer], auth_timeout_s=15)
    return device


def shell(device, command, timeout_s=60):
    try:
        out = device.shell(command, timeout_s=timeout_s)
    except TypeError:
        out = device.shell(command)
    if isinstance(out, bytes):
        return out.decode("utf-8", "replace")
    return out or ""


def wait_boot():
    for i in range(1, 181):
        booted = ""
        try:
            device = connect(timeout_s=10)
            try:
                booted = shell(device, "getprop sys.boot_completed", 10).strip()
            finally:
                device.close()
        except Exception as exc:
            print(f"boot poll {i}/180 connect failed: {exc}", flush=True)
        print(f"boot poll {i}/180 sys.boot_completed={booted}", flush=True)
        if booted == "1":
            return 0
        time.sleep(5)
    print("Android 14 did not finish booting", flush=True)
    return 1


class Test:
    def __init__(self):
        self.device = connect()
        self.result = "FAIL"
        self.reason = "not-completed"
        self.package = "unknown"
        self.play_tapped = False
        self.device_info = ""

    def sh(self, command, timeout_s=60):
        return shell(self.device, command, timeout_s)

    def capture(self, name):
        try:
            self.sh("screencap -p /sdcard/evidence.png", 30)
            self.device.pull("/sdcard/evidence.png", str(EVIDENCE / name))
        except Exception as exc:
            print(f"capture {name} failed: {exc}", flush=True)
            (EVIDENCE / name).touch()
        path = EVIDENCE / name
        print(f"{path} {path.stat().st_size if path.exists() else 0} bytes", flush=True)

    def dump_ui(self, name):
        try:
            self.sh("uiautomator dump /sdcard/window_dump.xml", 30)
            self.device.pull("/sdcard/window_dump.xml", str(EVIDENCE / name))
        except Exception as exc:
            print(f"dump_ui {name} failed: {exc}", flush=True)
        return EVIDENCE / name

    def ui_texts(self, dump_path):
        texts = []
        try:
            root = ET.parse(dump_path).getroot()
            for node in root.iter("node"):
                text = node.attrib.get("text", "").strip()
                desc = node.attrib.get("content-desc", "").strip()
                if text:
                    texts.append(text)
                if desc:
                    texts.append(f"[{desc}]")
        except Exception as exc:
            print(f"ui_texts failed: {exc}", flush=True)
        print("UI texts: " + " | ".join(texts[:80]), flush=True)
        return texts

    def print_logcat_excerpt(self):
        try:
            logcat = self.sh("logcat -d -v threadtime", 60)
            (EVIDENCE / "logcat.txt").write_text(logcat)
            lines = [
                line for line in logcat.splitlines()
                if self.package in line or "AndroidRuntime" in line or "FATAL" in line
            ]
            print("Logcat excerpt:\n" + "\n".join(lines[-120:]), flush=True)
        except Exception as exc:
            print(f"logcat excerpt failed: {exc}", flush=True)

    def tap_text(self, dump_path, pattern):
        try:
            root = ET.parse(dump_path).getroot()
        except Exception:
            return False
        for node in root.iter("node"):
            text = node.attrib.get("text", "")
            if not re.search(pattern, text, re.IGNORECASE):
                continue
            match = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.attrib.get("bounds", ""))
            if not match:
                continue
            x1, y1, x2, y2 = map(int, match.groups())
            x, y = (x1 + x2) // 2, (y1 + y2) // 2
            print(f"Tapping {text!r} at {x},{y}", flush=True)
            self.sh(f"input tap {x} {y}", 15)
            return True
        return False

    def finish(self):
        try:
            self.capture("screenshot-final.png")
            self.dump_ui("ui-final.xml")
            (EVIDENCE / "logcat.txt").write_text(self.sh("logcat -d -v threadtime", 60))
            (EVIDENCE / "dumpsys-window.txt").write_text(self.sh("dumpsys window windows", 30))
            (EVIDENCE / "dumpsys-activity-top.txt").write_text(self.sh("dumpsys activity top", 30))
        except Exception as exc:
            print(f"finish capture failed: {exc}", flush=True)
        result_text = (
            f"result={self.result}\nreason={self.reason}\n"
            f"package={self.package}\nplay_tapped={str(self.play_tapped).lower()}\n"
            f"release_tag={RELEASE_TAG}\nasset={ASSET}\n{self.device_info}"
        )
        (EVIDENCE / "result.txt").write_text(result_text)
        print(result_text, flush=True)
        summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a") as fh:
                fh.write("## Android companion test\n\n")
                fh.write("| Item | Value |\n|---|---|\n")
                fh.write(f"| Release | {RELEASE_TAG} / {ASSET} |\n")
                fh.write(f"| Package | {self.package} |\n")
                fh.write(f"| Play tapped | {self.play_tapped} |\n")
                fh.write(f"| Result | {self.result} ({self.reason}) |\n\n")
                fh.write("Screenshot and logcat are in the workflow artifact.\n")
        try:
            self.device.close()
        except Exception:
            pass

    def fail(self, reason):
        self.result = "FAIL"
        self.reason = reason
        return 1

    def packages(self):
        out = self.sh("pm list packages -3", 30)
        return sorted(line.replace("package:", "").strip() for line in out.splitlines() if line.strip())

    def launch(self):
        resolved = self.sh(
            "cmd package resolve-activity --brief -a android.intent.action.MAIN "
            f"-c android.intent.category.LAUNCHER {self.package}", 30)
        print(f"resolve-activity: {resolved}", flush=True)
        component = ""
        for line in resolved.splitlines():
            if "/" in line and self.package in line:
                component = line.strip()
        if component:
            out = self.sh(f"am start -W -n {component}", 30)
        else:
            out = self.sh(f"monkey -p {self.package} -c android.intent.category.LAUNCHER 1", 30)
        print(out, flush=True)
        return out

    def run(self):
        try:
            info = {}
            for key, prop in [
                ("android_release", "ro.build.version.release"),
                ("sdk", "ro.build.version.sdk"),
                ("abi", "ro.product.cpu.abi"),
                ("abilist", "ro.product.cpu.abilist"),
                ("model", "ro.product.model"),
                ("fingerprint", "ro.build.fingerprint"),
            ]:
                info[key] = self.sh(f"getprop {prop}", 15).strip()
            self.device_info = "".join(f"{k}={v}\n" for k, v in info.items())
            (EVIDENCE / "device-info.txt").write_text(self.device_info)
            print(self.device_info, flush=True)
            if info["android_release"] != "14":
                return self.fail("not-android-14")
            if info["sdk"] != "34":
                return self.fail("not-sdk-34")
            if info["abi"] != "arm64-v8a":
                return self.fail("not-arm64")
            self.sh("input keyevent 82", 15)
            self.sh("wm dismiss-keyguard", 15)
            before = self.packages()
            (EVIDENCE / "packages-before.txt").write_text("\n".join(before) + "\n")
            self.sh("logcat -c", 15)
            remote_apk = f"/data/local/tmp/{ASSET}"
            self.device.push(f"apk/{ASSET}", remote_apk)
            install_out = self.sh(f"pm install -r -t {remote_apk}", 180)
            (EVIDENCE / "install.txt").write_text(install_out)
            print(install_out, flush=True)
            if "success" not in install_out.lower():
                return self.fail("install-not-success")
            after = self.packages()
            (EVIDENCE / "packages-after.txt").write_text("\n".join(after) + "\n")
            new_packages = [p for p in after if p not in before]
            self.package = new_packages[0] if new_packages else "com.ripoteam.launcher"
            (EVIDENCE / "package.txt").write_text(self.package + "\n")
            path_out = self.sh(f"pm path {self.package}", 30)
            (EVIDENCE / "package-path.txt").write_text(path_out)
            if not path_out.strip().startswith("package:"):
                return self.fail("package-not-installed")
            self.sh(f"appops set --uid {self.package} REQUEST_INSTALL_PACKAGES allow", 15)
            self.sh(f"appops set {self.package} REQUEST_INSTALL_PACKAGES allow", 15)
            self.sh(f"pm grant {self.package} android.permission.POST_NOTIFICATIONS", 15)
            self.sh("logcat -c", 15)
            launch_out = self.launch()
            (EVIDENCE / "launch.txt").write_text(launch_out)
            pid = ""
            for attempt in range(6):
                time.sleep(5)
                pid = self.sh(f"pidof {self.package}", 15).strip()
                print(f"launch poll {attempt + 1}/6 pid={pid}", flush=True)
                if pid:
                    break
            self.capture("screenshot-launch.png")
            dump = self.dump_ui("ui-launch.xml")
            texts = self.ui_texts(dump)
            window_out = self.sh("dumpsys window windows", 30)
            focus = [line for line in window_out.splitlines() if "mCurrentFocus" in line or "mFocusedApp" in line]
            (EVIDENCE / "foreground-launch.txt").write_text("\n".join(focus) + "\n")
            print("\n".join(focus), flush=True)
            if not pid:
                ps_out = self.sh("ps -A", 30)
                print("ps matching package:\n" + "\n".join(
                    line for line in ps_out.splitlines() if self.package in line), flush=True)
                self.print_logcat_excerpt()
                if not any("play" in text.lower() for text in texts):
                    return self.fail("process-not-running-after-launch")
                print("Process not found but Play UI is visible; continuing", flush=True)
            if TAP_PLAY:
                for i in range(1, 25):
                    dump = self.dump_ui("ui-before-play.xml")
                    self.ui_texts(dump)
                    if self.tap_text(dump, r"play"):
                        self.play_tapped = True
                        break
                    print(f"Play not visible yet ({i}/24)", flush=True)
                    time.sleep(5)
                self.capture("screenshot-after-play-tap.png")
                if not self.play_tapped:
                    self.print_logcat_excerpt()
                    return self.fail("play-button-not-found")
                end = time.time() + WAIT_AFTER_PLAY
                while time.time() < end:
                    time.sleep(10)
                    dump = self.dump_ui("ui-during-wait.xml")
                    self.ui_texts(dump)
                    self.tap_text(dump, r"^ok$")
                    self.tap_text(dump, r"^allow$")
                    self.tap_text(dump, r"^install$")
                self.capture("screenshot-after-wait.png")
            logcat = self.sh("logcat -d -v threadtime", 60)
            (EVIDENCE / "logcat.txt").write_text(logcat)
            fatal = re.search(r"FATAL EXCEPTION(?:.*\n){0,5}.*" + re.escape(self.package), logcat)
            if fatal:
                self.print_logcat_excerpt()
                return self.fail("fatal-exception")
            if not self.sh(f"pidof {self.package}", 15).strip():
                (EVIDENCE / "process-end.txt").write_text(
                    "Companion process not running at end; it may have handed off to the game or installer.\n"
                )
            self.capture("screenshot.png")
            if not (EVIDENCE / "screenshot.png").stat().st_size:
                return self.fail("screenshot-empty")
            if not (EVIDENCE / "logcat.txt").stat().st_size:
                return self.fail("logcat-empty")
            self.result = "PASS"
            self.reason = "ok"
            return 0
        except Exception as exc:
            print(f"test failed with exception: {exc!r}", flush=True)
            return self.fail(f"exception-{type(exc).__name__}")
        finally:
            self.finish()


if __name__ == "__main__":
    if "--wait-boot" in sys.argv:
        sys.exit(wait_boot())
    sys.exit(Test().run())
