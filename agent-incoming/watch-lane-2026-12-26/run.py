import sys,time,urllib.request,urllib.error
print('STAGE',sys.argv[1:])
urls=['https://rooms.recflare.net/rooms/hot','https://rooms.recflare.net/rooms/recommendations','https://api.recflare.net/api/catalog/v1','https://api.recflare.net/api/gameconfigs/v1/all','https://discovery.recflare.net/','https://accounts.recflare.net/','https://match.recflare.net/','https://img.recflare.net/','https://cdn.recflare.net/','https://config.recflare.net/','https://api.recflare.net/']
for url in urls:
 for i in range(3):
  t0=time.time()
  try:
   req=urllib.request.Request(url,headers={'User-Agent':'flux-watch-timing'})
   with urllib.request.urlopen(req,timeout=15) as r: b=r.read(); print(url,i,r.status,round((time.time()-t0)*1000),'ms',len(b),'B cc=',r.headers.get('Cache-Control'),'xc=',r.headers.get('x-cache'))
  except urllib.error.HTTPError as e: b=e.read(); print(url,i,e.code,round((time.time()-t0)*1000),'ms',len(b),'B cc=',e.headers.get('Cache-Control'))
  except Exception as e: print(url,i,'ERR',round((time.time()-t0)*1000),'ms',e)
