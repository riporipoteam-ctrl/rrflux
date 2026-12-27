import subprocess,sys,json,urllib.request,time,gzip
def sh(c,n=9000):
 print('\n$ '+c,flush=True)
 r=subprocess.run(c,shell=True,text=True,capture_output=True,timeout=900)
 print((r.stdout+r.stderr)[-n:],flush=True);print('exit',r.returncode,flush=True);return r
print('STAGE',sys.argv[1:])
sh('ls -R server/apps/rooms/src | head -60; grep -RInE "rooms/hot|recommendations|/hot" server/apps/rooms/src | head -60')
sh('grep -RInE "Cache-Control|caches.default|serveStale|stale" server/apps/rooms/src | head -80')
for url in ['https://rooms.recflare.net/rooms/hot','https://rooms.recflare.net/rooms/recommendations']:
 for enc in ['identity','gzip']:
  t0=time.time();req=urllib.request.Request(url,headers={'Accept-Encoding':enc})
  with urllib.request.urlopen(req,timeout=20) as r: b=r.read();print(url,enc,r.status,round((time.time()-t0)*1000),'ms wire',len(b),'ce',r.headers.get('Content-Encoding'),'cc',r.headers.get('Cache-Control'))
  if enc=='identity':
   d=json.loads(b);print(' type',type(d).__name__,'len',len(d) if hasattr(d,'__len__') else '')
   item=d[0] if isinstance(d,list) and d else d
   if isinstance(item,dict):
    sizes=sorted(((len(json.dumps(v)),k) for k,v in item.items()),reverse=True);print(' keys',sizes[:20])
   print(' gzip-size',len(gzip.compress(b)))
