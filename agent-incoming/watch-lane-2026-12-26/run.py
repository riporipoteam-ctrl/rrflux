import subprocess,sys
def sh(c,n=12000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('git show --stat --oneline 31595326 | head -80')
sh('grep -RIn -A 25 -B 3 "function withCache\\|const withCache\\|async function withCache" server/apps --include=*.ts | head -120')
sh('grep -RInE "cachedJwtSecret|jwtSecret|JWT_SECRET|verifyJwt|verifyToken" server/apps --include=*.ts | head -80')
sh('grep -hE "^name|pattern|custom_domain" server/apps/*/wrangler.toml')
sh('grep -RIlE "catalog|gameconfig|discovery|playersettings|announcement" server/apps --include=*.ts | head -40')
sh('grep -l -iE "launcher|duo" .github/workflows/*.yml; gh release list --limit 5')
sh('cd game/patch-2026 && git log --oneline -8; grep -oE "[A-Za-z0-9_./-]+\\.cs" ../../agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch | sort -u | while read f; do if [ -e "$f" ]; then echo EXISTS $f; else echo MISSING $f; find . -name "$(basename $f)" | head -3; fi; done')
sh('ls server/apps; du -sh server/apps/*/src 2>/dev/null')
