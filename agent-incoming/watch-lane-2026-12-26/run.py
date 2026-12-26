import subprocess,sys,re,glob,time,urllib.request,ssl
def sh(c,n=9000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('grep -RInE "https://[a-z0-9.-]+" game/patch-2026/2026Patch/NetworkConfig.h launcher --include=*.h --include=*.json --include=*.js --include=*.ts 2>/dev/null | head -60')
sh('ls .github/workflows | grep -iE "launcher|release|publish|build|deploy"; gh release list --limit 5')
sh('grep -RInE "name:|on:|workflow_dispatch|push:" .github/workflows/build-recflare-installer.yml .github/workflows/launcher-ui-screenshots.yml .github/workflows/deploy-workers.yml 2>/dev/null | head -60')
hosts=[]
for f in glob.glob('server/apps/*/wrangler.toml'):
 t=open(f).read()
 for m in re.findall(r'pattern\s*=\s*"([^"]+)"',t): hosts.append((f,m))
print('ROUTES',hosts)
for f,m in hosts:
 h=m.split('/')[0].replace('*','x')
 if '.' not in h: continue
 url='https://'+h+'/'
 for i in range(2):
  t0=time.time()
  try:
   req=urllib.request.Request(url,headers={'User-Agent':'flux-watch-timing'})
   with urllib.request.urlopen(req,timeout=15) as r: body=r.read(); print(url,r.status,round((time.time()-t0)*1000),'ms',len(body),'B cache=',r.headers.get('Cache-Control'),'x-cache=',r.headers.get('x-cache'))
  except Exception as e: print(url,'ERR',round((time.time()-t0)*1000),'ms',e)
