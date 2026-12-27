# audit5: BestHTTP request timings from the real v90 client log
--- sample BestHTTP lines
grep: write error: Broken pipe
315:  at RecNet.KYWGTEMIXKR+NLDLYKSERBN.SCRUXREIHCM (BestHTTP.HTTPRequest a, BestHTTP.HTTPResponse b) [0x00000] in <00000000000000000000000000000000>:0 
316:  at BestHTTP.HTTPRequest.CallCallback () [0x00000] in <00000000000000000000000000000000>:0 
317:  at BestHTTP.ConnectionBase.HandleCallback () [0x00000] in <00000000000000000000000000000000>:0 
318:  at BestHTTP.HTTPManager.OnUpdate () [0x00000] in <00000000000000000000000000000000>:0 
365:  at RecNet.KYWGTEMIXKR+NLDLYKSERBN.SCRUXREIHCM (BestHTTP.HTTPRequest a, BestHTTP.HTTPResponse b) [0x00000] in <00000000000000000000000000000000>:0 
366:  at BestHTTP.HTTPRequest.CallCallback () [0x00000] in <00000000000000000000000000000000>:0 

--- BestHTTP lines containing time/ms

--- hosts seen in BestHTTP lines
      4 https://support.backtrace.io

--- BestHTTP lines t=118..200 (dorm load + after)

--- RecNet.Core.HTTP error lines all
[10:18:19] [795] [377.0415] [Error] [Unity | Error] [RecNet.Core.HTTP] POST Clubs subscription/22
[10:20:30] [976] [508.2126] [Error] [Unity | Error] [RecNet.Core.HTTP] POST Matchmaking matchmake/none
