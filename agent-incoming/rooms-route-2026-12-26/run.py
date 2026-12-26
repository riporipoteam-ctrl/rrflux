import os,re,subprocess,urllib.request,gzip,time
MODE=os.environ.get('MODE','inspect')
def get(url,enc='identity'):
 req=urllib.request.Request(url,headers={'Accept-Encoding':enc})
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
 print(' head',body[:200])
if MODE=='fix':
 p='server/apps/ns/src/endpoints.ts'; s=open(p).read()
 old='  doc.WWW = `https://www.${domain}`;'
 new=old+chr(10)+"  if (domain === 'recflare.net') doc.Rooms = 'https://rooms.ripo-ripoteam.workers.dev'; // compact worker; recflare zone is another CF account"
 assert old in s, 'ns WWW'
 open(p,'w').write(s.replace(old,new)); print('edited',p)
 p='game/installer/src/bepinex.rs'; s=open(p).read()
 assert 'CachedServerDomain=recflare.net' in s, 'cached'
 s=s.replace('CachedServerDomain=recflare.net','CachedServerDomain={}',1)
 s=s.replace('CachedServerDomain=recflare.net','CachedServerDomain=ripo-ripoteam.workers.dev')
 s,n=re.subn(r'(service_domain,\s+)(failover_host,)',r'\1service_domain,\n        \2',s,count=1)
 assert n==1, 'args'
 open(p,'w').write(s); print('edited',p)
 subprocess.run(['git','diff'])
 subprocess.run(['git','config','user.email','agent@rrflux.local'],check=True)
 subprocess.run(['git','config','user.name','rrflux agent'],check=True)
 subprocess.run(['git','add','-A'],check=True)
 subprocess.run(['git','commit','-m','Point client/discovery Rooms to compact workers.dev, recflare fallback only'],check=True)
 subprocess.run(['git','push'],check=True)
elif MODE=='verify':
 get('https://ns.ripo-ripoteam.workers.dev/')
 for path in ['/rooms/hot','/rooms/recommendations','/rooms/carousel','/rooms/featured']:
  get('https://rooms.ripo-ripoteam.workers.dev'+path)
  get('https://rooms.ripo-ripoteam.workers.dev'+path,'gzip')
 get('https://rooms.recflare.net/rooms/hot')
else:
 print('unknown MODE',MODE)
