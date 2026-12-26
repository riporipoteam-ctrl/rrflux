import subprocess,os,sys,time,json,urllib.request,gzip,hashlib,re
T0=time.time()
def log(*a):
 print('[%6.1fs]'%(time.time()-T0),*a,flush=True)
def sh(c,check=True):
 log('$',' '.join(c))
 r=subprocess.run(c,text=True,capture_output=True)
 if r.stdout.strip(): print(r.stdout.rstrip())
 if r.stderr.strip(): print(r.stderr.rstrip())
 if check and r.returncode: raise SystemExit('FAILED %s rc=%s'%(' '.join(c),r.returncode))
 return r
def out(c):
 return subprocess.check_output(c,text=True).strip()
def get(url,enc='identity'):
 req=urllib.request.Request(url,headers={'Accept-Encoding':enc,'User-Agent':'rrflux-verify/1.0','Accept':'application/json'})
 t=time.time()
 with urllib.request.urlopen(req,timeout=30) as r:
  raw=r.read(); status=r.status; hd={k.lower():v for k,v in r.headers.items()}
 ms=round((time.time()-t)*1000)
 body=gzip.decompress(raw) if hd.get('content-encoding')=='gzip' else raw
 data=json.loads(body)
 log('GET',url,'enc-req',enc,'status',status,'ms',ms,'wire',len(raw),'decoded',len(body),'cc',hd.get('cache-control'),'ce',hd.get('content-encoding'),'ct',hd.get('content-type'),'cf-cache',hd.get('cf-cache-status'),'age',hd.get('age'),'x-feed-cache',hd.get('x-feed-cache'))
 return status,ms,len(raw),len(body),hd,data
def results(d):
 return d if isinstance(d,list) else d.get('Results',d.get('results',[]))
def verify():
 res={}
 for i in range(3):
  s,ms,wire,dec,hd,d=get('https://rooms.ripo-ripoteam.workers.dev/rooms/hot')
  rs=results(d); res['hot%d'%i]={'ms':ms,'bytes':dec,'count':len(rs),'total':d.get('TotalResults') if isinstance(d,dict) else None,'cc':hd.get('cache-control')}
  assert s==200 and 'public' in (hd.get('cache-control') or '') and ('max-age=30' in (hd.get('cache-control') or '') or 's-maxage=180' in (hd.get('cache-control') or '')),hd
  assert dec<60000,'hot too large %s'%dec
  if i: time.sleep(2)
 log('hot first keys',sorted(rs[0].keys()) if rs else None)
 log('hot first has Roles',bool(rs and 'Roles' in rs[0]))
 s,ms,wire,dec,hd,d=get('https://rooms.ripo-ripoteam.workers.dev/rooms/hot','gzip')
 res['hot_gzip']={'ms':ms,'wire':wire,'decoded':dec,'ce':hd.get('content-encoding'),'cc':hd.get('cache-control')}
 for take in (1000,51,50,5):
  s,ms,wire,dec,hd,d=get('https://rooms.ripo-ripoteam.workers.dev/rooms/hot?take=%d'%take)
  n=len(results(d)); res['take%d'%take]={'ms':ms,'bytes':dec,'count':n}
  assert n<=min(take,50),'take clamp failed %s %s'%(take,n)
 rid=rs[0].get('RoomId') or rs[0].get('Id') or rs[0].get('roomId')
 log('detail id',rid,'name',rs[0].get('Name'))
 s,ms,wire,dec,hd,d=get('https://rooms.ripo-ripoteam.workers.dev/rooms/%s'%rid)
 roles=d.get('Roles') if isinstance(d,dict) else None
 log('detail keys',sorted(d.keys()) if isinstance(d,dict) else type(d),'Roles type',type(roles).__name__,'Roles len',len(roles) if isinstance(roles,list) else None,'SubRooms len',len(d.get('SubRooms',[])) if isinstance(d,dict) and isinstance(d.get('SubRooms'),list) else None)
 assert isinstance(roles,list),'detail Roles not preserved: %r'%(roles,)
 res['detail']={'id':rid,'ms':ms,'bytes':dec,'roles':len(roles),'cc':hd.get('cache-control')}
 log('VERIFY_JSON',json.dumps(res))
 return res
def deploy():
 before=set()
 try:
  before={x['databaseId'] for x in json.loads(out(['gh','run','list','--workflow','deploy-workers.yml','--limit','10','--json','databaseId']))}
 except Exception as e: log('before list err',e)
 t=time.time(); sh(['gh','workflow','run','deploy-workers.yml','--ref','main','-f','worker=rooms','-f','deploy_mode=custom-domain'])
 rid=None
 for i in range(60):
  time.sleep(5)
  runs=json.loads(out(['gh','run','list','--workflow','deploy-workers.yml','--limit','10','--json','databaseId,headSha,status,conclusion,url,createdAt']))
  new=[x for x in runs if x['databaseId'] not in before]
  if new:
   rid=new[0]['databaseId']; log('deploy run',new[0]); break
 assert rid,'deploy run not found'
 sh(['gh','run','watch',str(rid),'--exit-status','--interval','10'])
 log('deploy seconds',round(time.time()-t,1),'run',rid)
 sh(['gh','run','view',str(rid),'--json','databaseId,status,conclusion,url,headSha,createdAt,updatedAt'],check=False)
 return rid
def port():
 log('PORTING patch semantics onto current main (patch base predates public-feed/pageSkipTake)')
 dbp='server/packages/domain/src/rooms-db.ts'; ap='server/apps/rooms/src/rooms.app.ts'
 s=open(dbp).read()
 assert 'compactFeed' not in s
 helper='''// Feed rows are cards: SubRooms/Roles blow the payload up ~30x and no\n// feed client reads them (detail/bulk keep the full shape).\nfunction compactFeed(rooms: Record<string, unknown>[]) {\n\treturn rooms.map((room) => {\n\t\tconst { SubRooms, Roles, ...card } = room as Record<string, unknown> & {\n\t\t\tSubRooms?: unknown\n\t\t\tRoles?: unknown\n\t\t}\n\t\tvoid SubRooms\n\t\tvoid Roles\n\t\treturn card\n\t})\n}\n\n'''
 anchor='async function hydrateRoom('
 assert s.count(anchor)==1,s.count(anchor)
 s=s.replace(anchor,helper+anchor)
 s,n=re.subn(r'Results: await hydrateRooms\(db, (.+)\),',r'Results: compactFeed(await hydrateRooms(db, \1)),',s)
 log('rooms-db compactFeed sites',n); assert n==7,n
 open(dbp,'w').write(s)
 s=open(ap).read()
 n=s.count('pageSkipTake(c, 100)')
 s=s.replace('pageSkipTake(c, 100)','pageSkipTake(c, 30)')
 log('rooms.app default30 sites',n); assert n==9,n
 cap='Math.min(take, 100)'
 assert s.count(cap)==1,s.count(cap)
 s=s.replace(cap,'Math.min(take, 50)')
 open(ap,'w').write(s)
 log('PORT_OK cache headers already on main: publicFeed max-age=30, feed routes public')
stage=sys.argv[1] if len(sys.argv)>1 else 'apply'
log('stage',stage,'head',out(['git','rev-parse','HEAD']))
if stage=='verify':
 verify(); raise SystemExit(0)
if stage=='deploy':
 deploy(); time.sleep(5); verify(); raise SystemExit(0)
patch='agent-incoming/rooms-payload-2026-12-26/rooms-payload.patch'
assert os.path.exists(patch),'patch missing'
data=open(patch,'rb').read(); log('patch bytes',len(data),'sha256',hashlib.sha256(data).hexdigest())
sh(['git','status','--porcelain'])
sh(['git','apply','--stat',patch])
r=sh(['git','apply','--check','--verbose',patch],check=False)
if r.returncode==0:
 log('APPLY_CHECK_CLEAN'); sh(['git','apply',patch])
else:
 log('APPLY_CHECK_NOT_CLEAN on current main')
 port()
sh(['git','status','--porcelain'])
sh(['git','diff','--stat'])
sh(['git','diff'])
sh(['git','rm','-q',patch])
sh(['git','config','user.name','github-actions[bot]'])
sh(['git','config','user.email','41898282+github-actions[bot]@users.noreply.github.com'])
sh(['git','add','-A'])
sh(['git','diff','--cached','--stat'])
sh(['git','diff','--cached','--name-status'])
sh(['git','commit','-m','Compact rooms feed payload and cache'])
log('new head',out(['git','rev-parse','HEAD']))
r=sh(['git','push','origin','HEAD:main'],check=False)
if r.returncode:
 sh(['git','pull','--rebase','origin','main'])
 sh(['git','push','origin','HEAD:main'])
log('pushed head',out(['git','rev-parse','HEAD']))
deploy()
time.sleep(5)
verify()
log('ALL_DONE seconds',round(time.time()-T0,1))
