# gotfix204: version the pack-extraction done-marker.
#
# Why: budget203 (and every base-only candidate) extracts only the assets
# present in base.apk (13,996 files / 1,383 bundles) and then writes
# files/pack/.fluxrec_pack_done. A phone that already ran budget203 keeps
# that marker across an in-place upgrade (same package + signing key), so
# the fixed merged APK would see "pack already extracted", skip extraction,
# and stay black-screened with 1,404 catalog bundles still missing.
#
# Fix: require marker content "ok2\n" (written only by a build whose APK
# contains the fused asset packs). Any older marker ("ok\n" or absent)
# forces a full re-extract; flux_extract_entry already skips files whose
# size already matches, so this is cheap for correct installs.
#
# Runs after gotfix203_failover.py in the budget204 workflow; anchors match
# diag/budget203/fluxrec_runtime.final.cpp lines 1278 and 1305.

p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()


def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:80]))
    s = s.replace(old, new, 1)


if 'flux_pack_done_v2' in s:
    print('gotfix204 packversion already applied')
else:
    rep(
        '    if (access(kFluxPackDone, F_OK) == 0) { LOGI("fluxrec: pack already extracted"); return; }',
        '''    {
        // gotfix204: only a v2 marker (fused-pack build) counts as done.
        char marker[8] = {0};
        int mfd = open(kFluxPackDone, O_RDONLY);
        ssize_t mn = mfd >= 0 ? read(mfd, marker, sizeof(marker) - 1) : -1;
        if (mfd >= 0) close(mfd);
        if (mn >= 4 && memcmp(marker, "ok2\\n", 4) == 0) {
            LOGI("fluxrec: pack already extracted (v2)");
            return;
        }
        if (mn > 0) LOGI("fluxrec: stale pack marker, re-extracting (gotfix204)");
    }''',
    )
    rep(
        '    if (files > 0 && failed == 0) flux_write_small(kFluxPackDone, "ok\\n", 3);',
        '    if (files > 0 && failed == 0) flux_write_small(kFluxPackDone, "ok2\\n", 4);  // flux_pack_done_v2',
    )
    open(p, 'w').write(s)
    print('gotfix204 packversion applied')
