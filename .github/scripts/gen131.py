src = '.github/workflows/agent-phone-gotfix95.yml'
dst = '.github/workflows/agent-phone-gotfix131.yml'
s = open(src).read()


def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('gen131 anchor missing: ' + repr(old[:60]))
    s = s.replace(old, new, 1)


rep('name: Agent phone gotfix95 build crash-hook candidate and test',
    'name: Agent phone gotfix131 hook pack extract')
rep('      - .github/workflows/agent-phone-gotfix95.yml',
    '      - .github/workflows/agent-phone-gotfix131.yml')
rep('python3 .github/scripts/gotfix95_patch.py\n',
    'python3 .github/scripts/gotfix95_patch.py\n          python3 .github/scripts/gotfix131_pack.py\n')

# drop iOS download/patch steps from the test job
a = s.find('      - name: Download iOS IPA and extract outfits bundles\n')
b = s.find('      - name: Re-sign asset pack splits with same key\n')
if a < 0 or b < 0 or b < a:
    raise SystemExit('gen131 ios steps anchors missing a=%d b=%d' % (a, b))
s = s[:a] + s[b:]

# replace root pack copy + launch/ui block with hook-mode extraction loop
NL = chr(10)
lines = [
    '          rm -f candidate.apk sig/*.apk',
    '          docker exec control rm -rf /data/data/$PKG/files/pack || true',
    '          docker exec control ls -la /data/data/$PKG/files 2>&1 | head -40 > $d/appfiles-before.txt || true',
    '          for round in 1 2 3; do',
    '            docker exec control am force-stop $PKG || true',
    '            sleep 2',
    '            timeout 8 docker exec control am start -W -n $PKG/com.againstgravity.recroom.GooglePlayNativeActivity >> $d/start.log 2>&1 || true',
    '            sleep 100',
    '            echo round${round}_pid=$(docker exec control pidof $PKG | awk \'{print $1}\' || true) >> $d/pid.txt || true',
    '            docker exec control logcat -d -s FLUXREC | grep -a "pack " | tail -40 >> $d/pack.log || true',
    '            if docker exec control ls /data/data/$PKG/files/pack/.fluxrec_pack_done >/dev/null 2>&1; then',
    '              echo done_round=$round >> $d/pid.txt || true',
    '              break',
    '            fi',
    '          done',
    '          docker exec control ls /data/data/$PKG/files/pack 2>&1 | wc -l | tee $d/pack-count.txt || true',
    '          docker exec control ls /data/data/$PKG/files/pack | head -30 >> $d/pack-count.txt 2>&1 || true',
    '          sleep 20',
    '          echo final_pid=$(docker exec control pidof $PKG | awk \'{print $1}\' || true) >> $d/pid.txt || true',
]
new_block = NL.join(lines) + NL

a = s.find('          mkdir -p work/pack work/raw' + NL)
end_marker = '          docker exec control logcat -d -b main -b system > $d/main.log || true' + NL
b = s.find(end_marker)
if a < 0 or b < 0 or b < a:
    raise SystemExit('gen131 launch anchors missing a=%d b=%d' % (a, b))
s = s[:a] + new_block + s[b + len(end_marker):]

s = s.replace('unitygot95-candidate', 'unitygot131-candidate')
s = s.replace('unitygot95-report', 'unitygot131-report')
s = s.replace('diag/unity-gotfix95', 'diag/unity-gotfix131')
s = s.replace('Add unity GOT fixup 95 build log', 'Add unity GOT fixup 131 build log')
s = s.replace('Add gotfix95 crash hook report', 'Add gotfix131 pack report')
open(dst, 'w').write(s)
print('gen131 wrote', dst, len(s))
