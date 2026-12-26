import os,subprocess,urllib.request,gzip,time
MODE=os.environ.get('MODE','inspect')
def grep(pat,paths):
 print('GREP',pat,paths)
 r=subprocess.run(['grep','-rn','-E','-C','3',pat]+paths,capture_output=True,text=True)
 print(r.stdout[:14000]); print(r.stderr[:2000])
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
 print(' cc',hd.get('cache-control'),'ce',hd.get('content-encoding'),'cf',hd.get('cf-cache-status'),'age',hd.get('age'),'xfeed',hd.get('x-feed-cache'))
 print(' head',body[:200])
if MODE=='grep':
 grep('CachedServerDomain|FailoverHost|recflare',['game/installer/src','game/plugin-src'])
 grep('Rooms:',['server/apps/ns/src'])
 grep('hot|recommend|carousel|watch',['server/apps/rooms/src'])
 grep('rooms.recflare|CachedServerDomain',['game','launcher','client','mobile'])
elif MODE=='fix':
 p='server/apps/ns/src/endpoints.ts'; s=open(p).read()
 old='Rooms: `https://rooms.${domain}`,'
 new="Rooms: domain === 'recflare.net' ? 'https://rooms.ripo-ripoteam.workers.dev' : `https://rooms.${domain}`,"
 assert old in s
 open(p,'w').write(s.replace(old,new)); print('edited',p)
 subprocess.run(['git','diff'])
 subprocess.run(['git','config','user.email','agent@rrflux.local'],check=True)
 subprocess.run(['git','config','user.name','rrflux agent'],check=True)
 subprocess.run(['git','add','-A'],check=True)
 subprocess.run(['git','commit','-m','Point discovery Rooms to compact workers.dev'],check=True)
 subprocess.run(['git','push'],check=True)
elif MODE=='verify':
 get('https://ns.ripo-ripoteam.workers.dev/')
 for path in ['/rooms/hot','/rooms/recommendations','/rooms/carousel','/rooms/featured']:
  get('https://rooms.ripo-ripoteam.workers.dev'+path)
  get('https://rooms.ripo-ripoteam.workers.dev'+path,'gzip')
 get('https://rooms.recflare.net/rooms/hot')
else:
 print('unknown MODE',MODE)
