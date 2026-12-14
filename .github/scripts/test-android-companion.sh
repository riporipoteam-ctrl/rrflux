#!/usr/bin/env bash
# Install the FluxRec installer APK on the running ARM64 Android 14
# instance, launch it, tap Play if it appears, and capture
# screenshot + logcat evidence into evidence/.
set +e
set -uo pipefail
mkdir -p evidence
PLAY_TAPPED=false
RESULT=FAIL
REASON=not-completed
PKG=
RELEASE_TAG=${RELEASE_TAG:-fluxrec-android-installer}
ASSET=${ASSET:-FluxRec-Installer.apk}
TAP_PLAY=${TAP_PLAY:-true}
WAIT_AFTER_PLAY=${WAIT_AFTER_PLAY:-90}
capture() {
  timeout 30 adb exec-out screencap -p > "evidence/$1" 2>/dev/null || true
  ls -l "evidence/$1" || true
}
dump_ui() {
  timeout 30 adb shell uiautomator dump /sdcard/window_dump.xml >/dev/null 2>&1 || true
  timeout 30 adb pull /sdcard/window_dump.xml "$1" >/dev/null 2>&1 || true
}
tap_text() {
  local bounds x1 y1 x2 y2
  bounds=$(grep -oiE "text=\"$2\"[^>]*bounds=\"\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]\"" "$1" 2>/dev/null | head -n 1 | sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/')
  if [ -z "$bounds" ]; then return 1; fi
  read -r x1 y1 x2 y2 <<< "$bounds"
  echo "Tapping pattern $2 at $(( (x1 + x2) / 2 )),$(( (y1 + y2) / 2 )) bounds=$bounds"
  timeout 10 adb shell input tap $(( (x1 + x2) / 2 )) $(( (y1 + y2) / 2 ))
}
finish() {
  capture screenshot-final.png
  dump_ui evidence/ui-final.xml
  timeout 30 adb logcat -d -v threadtime > evidence/logcat.txt 2>/dev/null || true
  timeout 20 adb shell dumpsys window windows > evidence/dumpsys-window.txt 2>/dev/null || true
  timeout 20 adb shell dumpsys activity top > evidence/dumpsys-activity-top.txt 2>/dev/null || true
  {
    echo "result=$RESULT"
    echo "reason=$REASON"
    echo "package=${PKG:-unknown}"
    echo "play_tapped=$PLAY_TAPPED"
    echo "release_tag=$RELEASE_TAG"
    echo "asset=$ASSET"
    cat evidence/device-info.txt 2>/dev/null || true
  } | tee evidence/result.txt
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "## Android companion test"
      echo ""
      echo "| Item | Value |"
      echo "|---|---|"
      echo "| Release | $RELEASE_TAG / $ASSET |"
      echo "| Package | ${PKG:-unknown} |"
      echo "| Play tapped | $PLAY_TAPPED |"
      echo "| Result | $RESULT ($REASON) |"
      echo ""
      echo "Screenshot and logcat are in the workflow artifact."
    } >> "$GITHUB_STEP_SUMMARY"
  fi
}
trap finish EXIT
timeout 30 adb wait-for-device || true
{
  echo "android_release=$(timeout 10 adb shell getprop ro.build.version.release | tr -d '\r')"
  echo "sdk=$(timeout 10 adb shell getprop ro.build.version.sdk | tr -d '\r')"
  echo "abi=$(timeout 10 adb shell getprop ro.product.cpu.abi | tr -d '\r')"
  echo "abilist=$(timeout 10 adb shell getprop ro.product.cpu.abilist | tr -d '\r')"
  echo "model=$(timeout 10 adb shell getprop ro.product.model | tr -d '\r')"
  echo "fingerprint=$(timeout 10 adb shell getprop ro.build.fingerprint | tr -d '\r')"
} | tee evidence/device-info.txt
if ! grep -qx 'android_release=14' evidence/device-info.txt; then RESULT=FAIL; REASON=not-android-14; exit 1; fi
if ! grep -qx 'sdk=34' evidence/device-info.txt; then RESULT=FAIL; REASON=not-sdk-34; exit 1; fi
if ! grep -qx 'abi=arm64-v8a' evidence/device-info.txt; then RESULT=FAIL; REASON=not-arm64; exit 1; fi
timeout 10 adb shell input keyevent 82 || true
timeout 10 adb shell wm dismiss-keyguard || true
timeout 20 adb shell pm list packages -3 2>/dev/null | tr -d '\r' | sed 's/^package://' | sort > evidence/packages-before.txt || true
timeout 10 adb logcat -c || true
timeout 180 adb install -r "apk/$ASSET" 2>&1 | tee evidence/install.txt
if ! grep -qi Success evidence/install.txt; then RESULT=FAIL; REASON=install-not-success; exit 1; fi
timeout 20 adb shell pm list packages -3 2>/dev/null | tr -d '\r' | sed 's/^package://' | sort > evidence/packages-after.txt || true
PKG=$(comm -13 evidence/packages-before.txt evidence/packages-after.txt | head -n 1)
if [ -z "$PKG" ]; then PKG=com.ripoteam.launcher; fi
echo "$PKG" | tee evidence/package.txt
timeout 20 adb shell pm path "$PKG" 2>/dev/null | tr -d '\r' | tee evidence/package-path.txt
if ! grep -q '^package:' evidence/package-path.txt; then RESULT=FAIL; REASON=package-not-installed; exit 1; fi
timeout 10 adb shell appops set --uid "$PKG" REQUEST_INSTALL_PACKAGES allow || true
timeout 10 adb shell appops set "$PKG" REQUEST_INSTALL_PACKAGES allow || true
timeout 10 adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS || true
timeout 10 adb logcat -c || true
timeout 30 adb shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 2>&1 | tee evidence/launch.txt
sleep 10
capture screenshot-launch.png
dump_ui evidence/ui-launch.xml
timeout 20 adb shell dumpsys window windows 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' | tee evidence/foreground-launch.txt || true
if ! timeout 10 adb shell pidof "$PKG" >/dev/null 2>&1; then RESULT=FAIL; REASON=process-not-running-after-launch; exit 1; fi
if [ "$TAP_PLAY" = "true" ]; then
  for i in $(seq 1 24); do
    dump_ui evidence/ui-before-play.xml
    if tap_text evidence/ui-before-play.xml '[^\"]*[Pp][Ll][Aa][Yy][^\"]*'; then PLAY_TAPPED=true; break; fi
    echo "Play not visible yet ($i/24)"
    sleep 5
  done
  capture screenshot-after-play-tap.png
  if [ "$PLAY_TAPPED" != "true" ]; then RESULT=FAIL; REASON=play-button-not-found; exit 1; fi
  END=$((SECONDS + WAIT_AFTER_PLAY))
  while [ "$SECONDS" -lt "$END" ]; do
    sleep 10
    dump_ui evidence/ui-during-wait.xml
    tap_text evidence/ui-during-wait.xml '[Oo][Kk]' || true
    tap_text evidence/ui-during-wait.xml '[Aa]llow' || true
    tap_text evidence/ui-during-wait.xml '[Ii]nstall' || true
  done
  capture screenshot-after-wait.png
fi
timeout 30 adb logcat -d -v threadtime > evidence/logcat.txt 2>/dev/null || true
if grep -A 5 'FATAL EXCEPTION' evidence/logcat.txt 2>/dev/null | grep -q "$PKG"; then RESULT=FAIL; REASON=fatal-exception; exit 1; fi
if ! timeout 10 adb shell pidof "$PKG" >/dev/null 2>&1; then echo "Companion process not running at end; it may have handed off to the game or installer." | tee evidence/process-end.txt; fi
capture screenshot.png
if [ ! -s evidence/screenshot.png ]; then RESULT=FAIL; REASON=screenshot-empty; exit 1; fi
if [ ! -s evidence/logcat.txt ]; then RESULT=FAIL; REASON=logcat-empty; exit 1; fi
RESULT=PASS
REASON=ok
exit 0
