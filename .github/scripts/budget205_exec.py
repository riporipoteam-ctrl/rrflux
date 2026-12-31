import subprocess,os,re,yaml,sys,pathlib
# Android 1.2.0 install fix (2026-12-31): the old manifest patch replaced
# 1.1.91/1001091, which do not exist in the merged APK (real manifest is
# versionName 2026032301 / versionCode 23925262), so it was a silent no-op.
# APK versionCode must stay ABOVE 23925262 or phones with the old build get
# INSTALL_FAILED_VERSION_DOWNGRADE ("package appears to be invalid").
# android-version.json versionCode (1002000) is the updater scheme only.
OLD_CODE=23925262
NEW_CODE=23925462
wf=subprocess.check_output(['git','show','origin/main:.github/workflows/agent-phone-budget204.yml'],text=True)
wf=wf.replace('budget204','budget205').replace('diag/budget205','diag/budget204')
# Sign for every Android >= minSdk: no --max-sdk-version cap, explicit schemes.
wf=wf.replace('--min-sdk-version 26 --max-sdk-version 35',
              '--min-sdk-version 26 --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false')
# Stronger verify: certs + alignment + badging gates on the signed APK.
wf=wf.replace('verify --verbose single/','verify --verbose --print-certs single/')
gate=chr(10).join([
 '          python3 /tmp/check_align.py single/FluxRec-Android-2026032302-budget205.apk | tee $d/zipalign-check.log',
 '          echo ZIPALIGN_OK',
 '          aapt2=$(find bt -name aapt2 | head -1); chmod +x "$aapt2"',
 '          "$aapt2" dump badging single/FluxRec-Android-2026032302-budget205.apk > $d/badging.txt 2>&1 || true',
 '          head -5 $d/badging.txt',
 f"          grep -q \"versionCode='{NEW_CODE}'\" $d/badging.txt",
 "          grep -q \"minSdkVersion:'26'\" $d/badging.txt",
 "          grep -q \"native-code: 'arm64-v8a'\" $d/badging.txt",
 '          echo BADGING_GATE_OK',
])
wf=wf.replace('          rm -f fluxrec-key.jks merged-raw.apk',
              gate+chr(10)+'          rm -f fluxrec-key.jks merged-raw.apk')
data=yaml.safe_load(wf)
patch=chr(10).join([
 "python3 - <<'MP'",
 "import zipfile,struct",
 "z=zipfile.ZipFile('merged-raw.apk');d=z.read('AndroidManifest.xml');z.close()",
 f"old,new=struct.pack('<i',{OLD_CODE}),struct.pack('<i',{NEW_CODE})",
 "n=d.count(old);print('manifest versionCode occurrences',n)",
 "assert n>=1, 'versionCode 23925262 not found in merged manifest'",
 "d=d.replace(old,new)",
 "open('AndroidManifest.xml','wb').write(d);print('manifest patched',len(d))",
 "MP",
 "zip -q merged-raw.apk AndroidManifest.xml;rm -f AndroidManifest.xml",
 # gotfix207 branding: stock orange Rec Room icon/splash shipped because
 # this pipeline never replaced res/mipmap* (PC gets snow logo from the
 # launcher). Replace with the exact snow logo from main before align/sign.
 "git fetch origin main || true",
 "git show origin/main:.github/scripts/android_brand_apk.py > /tmp/android_brand_apk.py",
 "git show origin/main:game/installer/assets/fluxrec-winter-logo.png.b64 | base64 -d > /tmp/fluxrec-snow-logo.png",
 "python3 -m pip install -q pillow || pip install -q pillow",
 "python3 /tmp/android_brand_apk.py merged-raw.apk /tmp/fluxrec-snow-logo.png | tee /tmp/branding.log",
 "grep -q BRANDING_OK /tmp/branding.log",
 "git show origin/main:.github/scripts/android_patch_logo_bundles.py > /tmp/android_patch_logo_bundles.py",
 "python3 -m pip install -q UnityPy || pip install -q UnityPy",  # no etcpak: logo patch is pure-Python RGBA32, native codecs segfault
 "python3 /tmp/android_patch_logo_bundles.py merged-raw.apk /tmp/fluxrec-snow-logo.png | tee /tmp/logo-bundles.log",
 "grep -q LOGO_BUNDLES_OK /tmp/logo-bundles.log",
 # APKEditor merge output is NOT zipaligned and build-tools zipalign
 # cannot open >2GiB APKs, so align with the streaming python aligner
 # (16K page for stored .so) BEFORE signing; apksigner preserves it.
 "cat > /tmp/align_apk.py <<'PYEOF'",
 '#!/usr/bin/env python3',
 '"""zipalign replacement for >2GiB APKs (build-tools zipalign cannot open',
 "them: 'Unable to open as zip archive'). Streams entries raw (no",
 'recompression), pads local-header extra field (0xd935) so stored entry',
 'data starts 4-byte aligned (16K for stored .so), rebuilds central dir."""',
 'import struct, sys, shutil',
 'src, dst = sys.argv[1], sys.argv[2]',
 "fin = open(src, 'rb'); fout = open(dst, 'wb')",
 '# find EOCD',
 'fin.seek(0, 2); size = fin.tell()',
 'tail = min(size, 65557)',
 'fin.seek(size - tail); data = fin.read()',
 "i = data.rfind(b'PK\\x05\\x06'); assert i >= 0",
 "n, cdsize, cdoff = struct.unpack('<HII', data[i+10:i+20])[0], *struct.unpack('<II', data[i+12:i+20])",
 '# read CD',
 'fin.seek(cdoff); cd = fin.read(cdsize)',
 'entries = []; p = 0',
 'while p < len(cd):',
 "    assert cd[p:p+4] == b'PK\\x01\\x02'",
 "    f = struct.unpack('<IHHHHHHIIIHHHHHII', cd[p:p+46])",
 '    nlen, elen, clen = f[10], f[11], f[12]',
 '    name = cd[p+46:p+46+nlen]',
 '    entries.append([f, name, cd[p+46+nlen:p+46+nlen+elen], cd[p+46+nlen+elen:p+46+nlen+elen+clen]])',
 '    p += 46 + nlen + elen + clen',
 'assert len(entries) == n, (len(entries), n)',
 'entries.sort(key=lambda e: e[0][16])  # by local header offset',
 'new_cd = []',
 'for f, name, cextra, comment in entries:',
 '    method, csize, lho = f[4], f[8], f[16]',
 '    fin.seek(lho); lh = fin.read(30)',
 "    assert lh[:4] == b'PK\\x03\\x04', name",
 "    lnlen, lelen = struct.unpack('<HH', lh[26:30])",
 '    lname = fin.read(lnlen); lextra = fin.read(lelen)',
 '    assert lname == name',
 '    new_lho = fout.tell()',
 "    align = 16384 if (method == 0 and name.endswith(b'.so')) else 4",
 "    pad = b''",
 '    if method == 0:',
 '        data_off = new_lho + 30 + lnlen + lelen',
 '        rem = data_off % align',
 '        if rem:',
 '            need = align - rem',
 '            if need < 4:',
 '                need += align',
 "            pad = struct.pack('<HH', 0xd935, need - 4) + b'\\0' * (need - 4)",
 "    fout.write(lh[:26] + struct.pack('<HH', lnlen, lelen + len(pad)))",
 '    fout.write(lname); fout.write(lextra); fout.write(pad)',
 '    remaining = csize',
 '    while remaining:',
 '        chunk = fin.read(min(1048576, remaining))',
 '        assert chunk, name',
 '        fout.write(chunk); remaining -= len(chunk)',
 '    nf = list(f); nf[16] = new_lho',
 "    new_cd.append(struct.pack('<IHHHHHHIIIHHHHHII', *nf) + name + cextra + comment)",
 'new_cdoff = fout.tell()',
 'for rec in new_cd:',
 '    fout.write(rec)',
 'new_cdsize = fout.tell() - new_cdoff',
 "fout.write(struct.pack('<IHHHHIIH', 0x06054b50, 0, 0, n, n, new_cdsize, new_cdoff, 0))",
 'fout.close(); fin.close()',
 "print(f'ALIGNED entries={n} cdsize={new_cdsize} cdoff={new_cdoff}')",
 'PYEOF',
 "cat > /tmp/check_align.py <<'PYEOF'",
 '#!/usr/bin/env python3',
 'import struct, sys',
 'fn = sys.argv[1]',
 "f = open(fn, 'rb'); f.seek(0, 2); size = f.tell()",
 'tail = min(size, 65557); f.seek(size - tail); data = f.read()',
 "i = data.rfind(b'PK\\x05\\x06'); cdsize, cdoff = struct.unpack('<II', data[i+12:i+20])",
 'f.seek(cdoff); cd = f.read(cdsize); p = 0; bad = 0; stored = 0',
 'while p < len(cd):',
 "    fl = struct.unpack('<IHHHHHHIIIHHHHHII', cd[p:p+46])",
 '    nlen, elen, clen = fl[10], fl[11], fl[12]',
 '    name = cd[p+46:p+46+nlen].decode()',
 '    if fl[4] == 0:',
 '        stored += 1',
 '        f.seek(fl[16]); lh = f.read(30)',
 "        lnlen, lelen = struct.unpack('<HH', lh[26:30])",
 '        off = fl[16] + 30 + lnlen + lelen',
 "        align = 16384 if name.endswith('.so') else 4",
 '        if off % align:',
 '            bad += 1',
 "            if bad <= 5: print('UNALIGNED', name, off % align)",
 '    p += 46 + nlen + elen + clen',
 "print(f'stored={stored} unaligned={bad}')",
 'sys.exit(1 if bad else 0)',
 'PYEOF',
 "python3 /tmp/align_apk.py merged-raw.apk merged-aligned.apk",
 "mv merged-aligned.apk merged-raw.apk",
 "python3 /tmp/check_align.py merged-raw.apk && echo PRE_SIGN_ZIPALIGN_OK",
 "rm -rf orig mergein work;df -h .;ls -lh merged-raw.apk",
 "unzip -t merged-raw.apk | tail -2",
])+chr(10)
for job in data['jobs'].values():
 for step in job.get('steps',[]):
  if 'run' in step:
   pre='mkdir -p diag/budget204 diag/budget205 diag/budget204-single;'
   if 'Merge packs' in str(step.get('name','')):
    pre+='rm -rf cand;mkdir cand;cp candidate/*budget205-base.apk cand/;ls -l cand;'
   step['run']=pre+chr(10)+step['run'].replace('java -Xmx8g -jar "$jar" sign',patch+'java -Xmx8g -jar "$jar" sign')
def subst(s):
 s=re.sub(r'\$\{\{\s*secrets\.([A-Z0-9_]+)\s*\}\}',lambda m:os.environ.get(m.group(1),''),str(s))
 return s.replace('/home/runner/work/rrflux/rrflux',os.getcwd())
mode=os.environ.get('MODE','main')
for jobname,job in data['jobs'].items():
 print('=== JOB',jobname,mode,flush=True)
 for step in job.get('steps',[]):
  name=str(step.get('name',step.get('uses','step')))
  if mode=='main' and 'Redroid' in name: continue
  if mode=='redroid' and 'Redroid' not in name: continue
  if 'uses' in step:
   u=step['uses'];w=step.get('with') or {};print('uses',name,u,flush=True)
   if 'download-artifact' in u and jobname=='build':
    dest=str(w.get('path','art'));pathlib.Path(dest).mkdir(parents=True,exist_ok=True)
    env=dict(os.environ);env['GH_TOKEN']=os.environ.get('AUTH','')
    r=subprocess.run(['gh','run','download',str(w.get('run-id','')),'-n',str(w.get('name','')),'-D',dest,'-R','riporipoteam-ctrl/rrflux'],env=env)
    if r.returncode!=0: sys.exit(r.returncode)
   continue
  if 'run' not in step: continue
  env=dict(os.environ)
  for k,v in (job.get('env') or {}).items(): env[k]=subst(v)
  for k,v in (step.get('env') or {}).items(): env[k]=subst(v)
  print('=== STEP',name,flush=True)
  r=subprocess.run(['bash','-x','-e','-o','pipefail','-c',subst(step['run'])],env=env,cwd=step.get('working-directory') or None)
  if r.returncode!=0:
   print('STEP FAILED',name,r.returncode,flush=True)
   subprocess.run('docker logs control 2>&1 | tail -50; ls -la single diag/budget204-single 2>/dev/null',shell=True)
   sys.exit(r.returncode)
print('EXEC_OK',mode,flush=True)
