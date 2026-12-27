import os,subprocess,urllib.request,gzip,time
MODE=os.environ.get('MODE','verify')
def get(url,enc='identity'):
 h={'Accept-Encoding':enc,'User-Agent':'rrflux-verify/1.0'}
 req=urllib.request.Request(url,headers=h)
 t=time.time()
 try:
  with urllib.request.urlopen(req,timeout=30) as r:
   raw=r.read(); hd={k.lower():v for k,v in r.headers.items()}; st=r.status
 except Exception as e:
  print('GET',url,enc,'ERR',e); return
 body=gzip.decompress(raw) if hd.get('content-encoding')=='gzip' else raw
 print('GET',url,enc,st,round((time.time()-t)*1000),'ms wire',len(raw),'dec',len(body))
 print(' cc',hd.get('cache-control'),'ce',hd.get('content-encoding'))
 print(' cf',hd.get('cf-cache-status'),'age',hd.get('age'),'xfeed',hd.get('x-feed-cache'))
 print(' head',body[:240])
if MODE=='verify':
 get('https://ns.ripo-ripoteam.workers.dev/')
 for path in ['/rooms/hot','/rooms/recommendations','/rooms/carousel','/rooms/featured']:
  get('https://rooms.ripo-ripoteam.workers.dev'+path)
  get('https://rooms.ripo-ripoteam.workers.dev'+path,'gzip')
 get('https://rooms.recflare.net/rooms/hot')
 r=subprocess.run(['grep','-rn','CachedServerDomain','game/installer/src/bepinex.rs'],capture_output=True,text=True)
 print(r.stdout)
 r=subprocess.run(['grep','-rn','doc.Rooms','server/apps/ns/src/endpoints.ts'],capture_output=True,text=True)
 print(r.stdout)
else:
 print('unknown MODE',MODE)
