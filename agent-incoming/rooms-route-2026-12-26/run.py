import os,json,urllib.request,urllib.error,gzip,time
TOK=os.environ['CLOUDFLARE_API_TOKEN']; ACCT=os.environ.get('CLOUDFLARE_ACCOUNT_ID','')
def cf(m,p,data=None):
 req=urllib.request.Request('https://api.cloudflare.com/client/v4'+p,method=m,data=json.dumps(data).encode() if data is not None else None,headers={'Authorization':'Bearer '+TOK,'Content-Type':'application/json'})
 try:
  with urllib.request.urlopen(req,timeout=30) as r: return r.status,json.loads(r.read() or b'{}')
 except urllib.error.HTTPError as e:
  try: return e.code,json.loads(e.read() or b'{}')
  except Exception: return e.code,{}
def show(label,m,p,data=None):
 s,d=cf(m,p,data); print(label,'HTTP',s,'success',d.get('success'),'errors',d.get('errors')); print(json.dumps(d.get('result'),indent=1)[:12000]); return s,d
print('env account',ACCT)
show('token verify','GET','/user/tokens/verify')
s,accts=show('accounts','GET','/accounts?per_page=50')
s,zones=show('zones recflare','GET','/zones?name=recflare.net')
show('all zones','GET','/zones?per_page=50')
ids=[]
for a in (accts.get('result') or []): ids.append(a['id'])
if ACCT and ACCT not in ids: ids.append(ACCT)
for z in (zones.get('result') or []):
 if z.get('account',{}).get('id') not in ids: ids.append(z['account']['id'])
for aid in ids:
 print('=== account',aid)
 s,d=show('workers domains','GET',f'/accounts/{aid}/workers/domains')
 s,d=show('workers scripts','GET',f'/accounts/{aid}/workers/scripts')
 for sc in (d.get('result') or []):
  if 'room' in sc.get('id',''): print('ROOM SCRIPT',json.dumps(sc))
 s,d=cf('GET',f'/accounts/{aid}/workers/services/rooms')
 print('service rooms HTTP',s,json.dumps(d.get('result'))[:4000],d.get('errors'))
for z in (zones.get('result') or []):
 zid=z['id']; print('=== zone',zid,z.get('name'),'account',z.get('account'))
 show('zone routes','GET',f'/zones/{zid}/workers/routes')
 show('dns rooms','GET',f'/zones/{zid}/dns_records?name=rooms.recflare.net')
def hot(url):
 for enc in ('identity','gzip'):
  req=urllib.request.Request(url,headers={'Accept-Encoding':enc,'User-Agent':'rrflux-verify/1.0'})
  t=time.time()
  with urllib.request.urlopen(req,timeout=30) as r:
   raw=r.read(); hd={k.lower():v for k,v in r.headers.items()}
  body=gzip.decompress(raw) if hd.get('content-encoding')=='gzip' else raw
  print('HOT',url,enc,'status',r.status,'ms',round((time.time()-t)*1000),'wire',len(raw),'decoded',len(body),'cc',hd.get('cache-control'),'ce',hd.get('content-encoding'),'cf-cache',hd.get('cf-cache-status'),'age',hd.get('age'),'x-feed',hd.get('x-feed-cache'),'hasRoles',b'"Roles"' in body[:200000])
hot('https://rooms.recflare.net/rooms/hot')
hot('https://rooms.ripo-ripoteam.workers.dev/rooms/hot')
