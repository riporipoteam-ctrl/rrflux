import subprocess,sys,os
def sh(c):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-12000:],flush=True)
 print('exit',r.returncode,flush=True)
 return r
stage=sys.argv[1] if len(sys.argv)>1 else 'recon'
print('STAGE',stage)
if stage=='recon':
 sh('git log --oneline -5; git submodule status; ls -la; ls server/apps; ls client; ls launcher')
 sh('find . -maxdepth 4 -iname "*patch-2026*" -o -maxdepth 4 -name wrangler.toml -o -maxdepth 4 -name wrangler.jsonc | head -100')
 sh('cat server/package.json 2>/dev/null | head -80; ls server/apps/*/src 2>/dev/null | head -100')
 sh('grep -RInE "video|watch|thumbnail|/image|matchmaking|rooms" server/apps --include=*.ts | head -200')
 sh('grep -RInE "https://[a-z0-9.-]+(flux|workers.dev|rec\.net)[a-z0-9./_-]*" launcher server .github/workflows client --include=*.ts --include=*.tsx --include=*.js --include=*.json --include=*.yml --include=*.toml --include=*.md 2>/dev/null | grep -v node_modules | head -200')
 sh('ls .github/workflows | grep -iE "duo|launcher|client|release|publish|watch"; grep -RInE "duo|patch-2026" .github/workflows launcher --include=*.yml --include=*.json --include=*.ts --include=*.js 2>/dev/null | head -150')
 sh('for d in client/patch-2026 patch-2026 game/patch-2026; do if [ -d "$d" ]; then echo FOUND $d; git -C "$d" status --short; git -C "$d" log --oneline -3; git -C "$d" apply --check "$PWD/agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch" && echo PATCH_APPLIES; ls "$d" | head -50; fi; done')
 sh('cat launcher/package.json 2>/dev/null | head -100; ls -R launcher | head -120')
else:
 print('unknown stage')
