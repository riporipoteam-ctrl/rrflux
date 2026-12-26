import subprocess,sys,re,glob
def sh(c,n=8000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('cd game/patch-2026 && ls -la && git log --oneline -10 && git show --stat --oneline HEAD | head -40')
sh('find game/patch-2026 -maxdepth 3 -type f | head -80; du -sh game/patch-2026')
sh('head -60 .github/workflows/game-duo-test.yml; echo ---; head -60 .github/workflows/game-duo-2026.yml')
sh('ls .github/workflows | grep -iE "launcher|release|publish|build"; gh release list --limit 5')
sh('for f in server/apps/*/wrangler.toml; do echo $f; grep -E "^name|pattern" $f; done')
sh('grep -RInE "withCache\\(|cachedRead\\(|x-cache|Cache-Control" server/apps --include=*.ts | head -100')
sh('grep -RInE "catalog|gameconfigs|discovery|playersettings|announcement|config/v2" server/apps --include=*.ts | head -100')
