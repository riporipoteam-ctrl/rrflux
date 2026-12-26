import subprocess,sys,os,shutil
def sh(c,n=9000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('ls -l agent-incoming/watch-lane-2026-12-26/; file agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch; head -20 agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch; grep -c "^diff" agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch; grep "^diff" agent-incoming/watch-lane-2026-12-26/patch-2026-watch-lane-b.patch')
sh('cd game/patch-2026 && git log --oneline -3 && grep -RIn "WatchImageCache\\|watch-image\\|Watch.*Cache" --include=*.cs . | head -50; ls')
sh('for p in caches.default Cache-Control waitUntil thumbnail video watch KV; do echo -n "$p "; grep -R "$p" server/apps --include=*.ts | wc -l; done; ls server/apps')
sh('wc -l server/apps/*/src/*.ts 2>/dev/null | sort -n | tail -40')
sh('for a in videos img rooms accounts api matchmaking; do echo ===$a; ls server/apps/$a 2>/dev/null; cat server/apps/$a/wrangler.toml 2>/dev/null | head -50; cat server/apps/$a/wrangler.jsonc 2>/dev/null | head -50; done')
sh('ls .github/workflows; gh release list --limit 8')
sh('grep -l -i duo .github/workflows/*.yml; for f in $(grep -l -i duo .github/workflows/*.yml); do echo ===$f; head -70 $f; done')
sh('mkdir -p agent-incoming/watch-lane-2026-12-26/snap && for a in videos img rooms; do mkdir -p agent-incoming/watch-lane-2026-12-26/snap/$a; cp -r server/apps/$a/src agent-incoming/watch-lane-2026-12-26/snap/$a/ 2>/dev/null; cp server/apps/$a/wrangler.* agent-incoming/watch-lane-2026-12-26/snap/$a/ 2>/dev/null; done; find agent-incoming/watch-lane-2026-12-26/snap -type f | xargs wc -c | tail -30')
