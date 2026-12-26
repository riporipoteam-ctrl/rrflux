import subprocess,sys
def sh(c,n=14000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True)
 print('exit',r.returncode,flush=True)
 return r
print('STAGE',sys.argv[1:] )
sh('git log --oneline -8; git submodule status; ls server/apps; ls game; ls launcher; ls .github/workflows')
sh('cd game/patch-2026 && git log --oneline -5 && git status --short && (git apply --check $OLDPWD/agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch && echo PATCH_FORWARD_APPLIES || echo PATCH_FORWARD_NO) && (git apply --reverse --check $OLDPWD/agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch && echo PATCH_ALREADY_APPLIED || echo PATCH_NOT_APPLIED)')
sh('grep -RInE "caches\\.default|Cache-Control|waitUntil|KV|thumbnail|video|watch" server/apps --include=*.ts | head -250')
sh('find server -maxdepth 4 -name "wrangler.*" | sort; for f in $(find server/apps -maxdepth 2 -name "wrangler.*" | sort); do echo ===$f; head -60 $f; done')
sh('ls server/apps/*/src 2>/dev/null; cat server/package.json')
sh('grep -RInE "duo|Duo" .github/workflows scripts launcher game/installer 2>/dev/null | head -200; gh release list --limit 10')
sh('grep -RhoE "https://[A-Za-z0-9.-]+" .github/workflows launcher game/installer server/apps --include=*.yml --include=*.json --include=*.ts --include=*.toml 2>/dev/null | sort | uniq -c | sort -rn | head -80')
