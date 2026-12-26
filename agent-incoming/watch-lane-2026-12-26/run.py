import subprocess,sys
def sh(c,n=10000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('git log --oneline -12; git show --stat --oneline 31595326 | head -60')
sh('grep -RInE "cachedJwtSecret|withCache|x-cache|x-feed-cache|Cache-Control|caches.default" server/apps --include=*.ts | head -120')
sh('cd game/patch-2026 && git log --oneline -12 && grep -RInE "WatchImageCache|EnsureLoaded|LoadSceneAsync" --include=*.cs . | head -80')
sh('grep -RInE "routes|pattern|custom_domain|workers_dev|name =" server/apps/*/wrangler.toml | head -160')
sh('ls .github/workflows; gh release list --limit 8; cat launcher/package.json | head -60')
sh('for u in https://api.fluxrec.net/ https://rooms.fluxrec.net/ https://accounts.fluxrec.net/ https://match.fluxrec.net/ https://img.fluxrec.net/ https://cdn.fluxrec.net/; do echo $u; curl -s -o /dev/null -w "%{http_code} %{time_total}s %{size_download}B\\n" --max-time 15 $u; done')
