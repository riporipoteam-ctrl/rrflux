import subprocess,sys
def sh(c,n=9000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('for f in server/apps/*/wrangler.toml; do echo $f; grep -E "^name|pattern" $f; done')
sh('for p in cachedSecret withCache cachedRead x-cache Cache-Control stale-while-revalidate WatchImageCache; do echo -n "$p server="; grep -R "$p" server/apps --include=*.ts | wc -l; echo -n "$p patch2026="; grep -R "$p" game/patch-2026/2026Patch 2>/dev/null | wc -l; done')
sh('grep -RInE "watch|thumbnail|image.*cache|cache.*image" game/patch-2026/2026Patch --include=*.cpp --include=*.h -i | head -80')
sh('ls .github/workflows | grep -iE "launcher|release|publish|build"; head -80 .github/workflows/launcher-build.yml 2>/dev/null; cat launcher/package.json | head -50')
sh('gh release list --limit 5; ls server; cat server/package.json | head -60')
sh('cd game/patch-2026 && git log --oneline -6 && git show --stat --oneline HEAD | head -30')
