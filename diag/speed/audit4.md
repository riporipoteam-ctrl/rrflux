# audit4: room-load stall analysis
--- phase lines (time in s; delta from previous phase)
awk: cmd. line:1: match($0,/\[[0-9]+\.[0-9]+\]/){t=substr($0,RSTART+1,RLENGTH-2)+0; if (prev==0) prev=t; printf "+%6.1fs t=%8.1f %s\n", t-prev, t, substr($0, length($0)-110)} prev=t}
awk: cmd. line:1:                                                                                                                                                                    ^ syntax error
grep: write error: Broken pipe

--- gaps > 4s between any log lines (top 40)
  7.6s gap: t=     8.8 | [10:12:11] [1] [8.7528] [Log] [Default] Applied GAMEPAD Control Scheme: DEFAULT, Gamepad: 
 82.3s gap: t=    94.6 | [10:13:36] [350] [94.5597] [Exception] [Unity | Error] Response was empty
  5.0s gap: t=   101.2 | [10:13:43] [360] [101.1934] [Exception] [Unity | Error] Malformed Response: '{}'
 17.7s gap: t=   118.9 | [10:14:01] [439] [118.9236] [Exception] [Unity | Error] Malformed Response: '{}'
  5.0s gap: t=   126.4 | [10:14:08] [460] [126.3893] [Log] [Unity] [RoomLoad.RoomManager]  is leaving to go to room: 53/65 instance:1000001
  7.5s gap: t=   156.5 | [10:14:38] [624] [156.5471] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerEvents.Invoke(65,53,Load)
180.9s gap: t=   337.5 | [10:17:39] [763] [337.4537] [Exception] [Unity | Error] HTTP Error 404
 16.2s gap: t=   377.0 | [10:18:19] [795] [377.0415] [Error] [Unity | Error] [RecNet.Core.HTTP] POST Clubs subscription/22
 47.0s gap: t=   426.3 | [10:19:08] [838] [426.2745] [Exception] [Unity | Error] HTTP Error 404
  4.7s gap: t=   434.7 | [10:19:17] [845] [434.7126] [Exception] [Unity | Error] HTTP Error 404
 44.1s gap: t=   480.0 | [10:20:02] [885] [480.0142] [Exception] [Unity | Error] HTTP Error 404
  9.5s gap: t=   493.2 | [10:20:15] [895] [493.1714] [Error] [Unity | Error] [RecNet.Features.Matchmaking] Timed out trying to send presence heartbeats.
  6.6s gap: t=   508.2 | [10:20:30] [976] [508.2126] [Error] [Unity | Error] [RecNet.Core.HTTP] POST Matchmaking matchmake/none
1002.8s gap: t=  1512.2 | [10:20:32] [985] [1512.1775] [Log] [Default] Applied GAMEPAD Control Scheme: DEFAULT, Gamepad: 
  9.9s gap: t=  1529.2 | [10:20:45] [1053] [1529.1817] [Log] [Unity] [Network.TachyonClient] TachyonClient.Disconnect
 26.3s gap: t=  1556.5 | [10:20:46] [1061] [1556.5500] [Log] [Default] Applied GAMEPAD Control Scheme: DEFAULT, Gamepad: 
 51.5s gap: t=  1609.7 | [10:21:40] [1298] [1609.7095] [Log] [Unity] [Network.TachyonClient] TachyonClient.Disconnect
109.3s gap: t=  1720.0 | [10:21:41] [1306] [1720.0088] [Log] [Default] Applied GAMEPAD Control Scheme: DEFAULT, Gamepad: 

--- HTTP-ish lines in player log
3472

--- room load summary lines
[10:14:27] [600] [145.4747] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [600][140.96] Room load complete
[10:14:38] [624] [156.5611] [Log] [Unity] [RoomLoad.RoomManager] -- Initial Room Load '@FluxTester42's Dorm' (53.65) [instance 1000001] --
[10:20:23] [902] [501.1038] [Log] [Unity] [RoomLoad.RoomManager] -- Initial Room Load 'DormRoom' (53.65) [instance -1] --

--- patch log response/hosts (tracing off?)
0

--- player log around dorm load 131-190s (count of lines per 5s)
125 24
130 80
135 147
140 151
145 87
155 5
