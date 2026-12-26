# audit13: what happens t=137..146 (end of dorm load) + workflow names
--- line counts per 0.5s in 136..147
136.5 16
137 22
137.5 22
138 16
138.5 18
139 1
139.5 17
140 19
140.5 15
141 13
141.5 11
142 18
142.5 7
143 19
143.5 23
144 8
144.5 18
145 72
145.5 3
146 1
146.5 1

--- sample lines 137.6..146 (only non-RunFor lines, first 60)
[10:14:19] [519] [137.6116] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:19] [519] [137.6118] [Log] [Unity] [RoomLoad.RoomManager] RoomOperationRequestSerialization.Deserialize(Google.Protobuf.ByteString, PhaseChange, Invalid, 0, (Null))
[10:14:19] [519] [137.6120] [Log] [Unity] [RoomLoad.RoomManager] END: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:19] [519] [137.6123] [Log] [BufferedEventHelper] Send receive took 292.9871ms / 4frames
[10:14:19] [519] [137.6125] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [519][133.10] Moving to phase RUN_MIGRATIONS... (Handlers:00000000-0000-0000-000
[10:14:19] [519] [137.6128] [Log] [Unity] [RoomLoad.RoomManager] Waiting for 0 authority handlers: 
[10:14:19] [519] [137.6180] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [519][133.11] All handlers complete
[10:14:19] [519] [137.6205] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [519][133.11] Moved to phase RUN_MIGRATIONS
[10:14:19] [519] [137.6207] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [519][133.11] Migrations Complete.
[10:14:19] [519] [137.6209] [Log] [Unity] [RoomLoad.RoomManager] START: MasterLockedPhaseChangeBlock
[10:14:19] [519] [137.6237] [Log] [BufferedEventHelper] Waiting to receive buffered message
[10:14:20] [522] [137.8929] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:20] [522] [137.8945] [Log] [Unity] [RoomLoad.RoomManager] END: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:20] [522] [137.8949] [Log] [BufferedEventHelper] Send receive took 271.3225ms / 3frames
[10:14:20] [522] [137.8969] [Log] [BufferedEventHelper] Slice MasterBlock / 841cebfa-6eeb-4aaf-9831-e65dbfbc1963 started
[10:14:20] [522] [137.8971] [Log] [BufferedEventHelper] New Slice ID added: 841cebfa-6eeb-4aaf-9831-e65dbfbc1963
[10:14:20] [522] [137.8973] [Log] [Unity] [RoomLoad.RoomManager] START: MasterLockedCodeBlock
[10:14:20] [522] [137.8977] [Log] [BufferedEventHelper] Waiting to receive buffered message
[10:14:20] [525] [138.1262] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:20] [525] [138.1266] [Log] [Unity] [RoomLoad.RoomManager] RoomOperationRequestSerialization.Deserialize(Google.Protobuf.ByteString, PhaseChange, Invalid, 0, (Null))
[10:14:20] [525] [138.1267] [Log] [Unity] [RoomLoad.RoomManager] END: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:20] [525] [138.1270] [Log] [BufferedEventHelper] Send receive took 229.3962ms / 3frames
[10:14:20] [525] [138.1272] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [525][133.62] Moving to phase PRE_DESTROY_OLD_OBJECTS... (Handlers:00000000-0000
[10:14:20] [525] [138.1275] [Log] [Unity] [RoomLoad.RoomManager] Waiting for 0 authority handlers: 
[10:14:20] [525] [138.1281] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [525][133.62] All handlers complete
[10:14:20] [525] [138.1309] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [525][133.62] Moved to phase PRE_DESTROY_OLD_OBJECTS
[10:14:20] [525] [138.1312] [Log] [Unity] [RoomLoad.RoomManager] START: DestroyOldObjects
[10:14:20] [525] [138.1316] [Log] [BufferedEventHelper] Waiting to receive buffered message
[10:14:20] [529] [138.4432] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:20] [529] [138.4435] [Log] [Unity] [RoomLoad.RoomManager] RoomOperationRequestSerialization.Deserialize(Google.Protobuf.ByteString, CompletionMark, Invalid, 0, (Null))
[10:14:20] [529] [138.4437] [Log] [Unity] [RoomLoad.RoomManager] END: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:20] [529] [138.4440] [Log] [BufferedEventHelper] Send receive took 312.5438ms / 4frames
[10:14:20] [530] [138.5222] [Log] [Unity] [RoomLoad.RoomManager] END: DestroyOldObjects
[10:14:20] [530] [138.5227] [Log] [BufferedEventHelper] Waiting to receive buffered message
[10:14:21] [533] [138.7590] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:21] [533] [138.7593] [Log] [Unity] [RoomLoad.RoomManager] RoomOperationRequestSerialization.Deserialize(Google.Protobuf.ByteString, PhaseChange, Invalid, 0, (Null))
[10:14:21] [533] [138.7595] [Log] [Unity] [RoomLoad.RoomManager] END: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:21] [533] [138.7597] [Log] [BufferedEventHelper] Send receive took 237.2188ms / 3frames
[10:14:21] [533] [138.7600] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [533][134.25] Moving to phase POST_DESTROY_OLD_OBJECTS... (Handlers:00000000-000
[10:14:21] [533] [138.7603] [Log] [Unity] [RoomLoad.RoomManager] Waiting for 0 authority handlers: 
[10:14:21] [533] [138.7740] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [533][134.26] All handlers complete
[10:14:21] [533] [138.7765] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [533][134.27] Moved to phase POST_DESTROY_OLD_OBJECTS
[10:14:21] [533] [138.7768] [Log] [Unity] [RoomLoad.RoomManager] START: Create CV1 Mappings
[10:14:21] [533] [138.7769] [Log] [Unity] [RoomLoad.RoomManager] END: Create CV1 Mappings
[10:14:21] [538] [139.2106] [Log] [BufferedEventHelper] Waiting to receive buffered message
[10:14:21] [542] [139.5916] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:21] [542] [139.5918] [Log] [Unity] [RoomLoad.RoomManager] RoomOperationRequestSerialization.Deserialize(Google.Protobuf.ByteString, PhaseChange, Invalid, 0, (Null))
[10:14:21] [542] [139.5920] [Log] [Unity] [RoomLoad.RoomManager] END: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:21] [542] [139.5923] [Log] [BufferedEventHelper] Send receive took 381.8167ms / 4frames
[10:14:21] [542] [139.5925] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [542][135.08] Moving to phase PRE_INSTANTIATE_OBJECTS... (Handlers:00000000-0000
[10:14:21] [542] [139.5927] [Log] [Unity] [RoomLoad.RoomManager] Waiting for 0 authority handlers: 
[10:14:22] [542] [139.7510] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [542][135.24] All handlers complete
[10:14:22] [542] [139.7536] [Log] [Unity] [RoomLoad.RoomManager] <color=green><><></color> [a820aca0-ffda-4df7-8556-061fa2c1fc8a] [542][135.24] Moved to phase PRE_INSTANTIATE_OBJECTS
[10:14:22] [542] [139.7539] [Log] [Unity] [RoomLoad.RoomManager] START: InstantiateObjects
[10:14:22] [542] [139.7540] [Log] [Unity] [RoomLoad.RoomManager] START: PreInstantiateObjects
[10:14:22] [542] [139.7566] [Log] [Unity] [RoomLoad.RoomManager] PreInstantiateObjects.BulkInstantiateObjects(0)
[10:14:22] [542] [139.7590] [Log] [Unity] [RoomLoad.RoomManager] END: PreInstantiateObjects
[10:14:22] [542] [139.7593] [Log] [BufferedEventHelper] Waiting to receive buffered message
[10:14:22] [546] [140.0476] [Log] [Unity] [RoomLoad.RoomManager] START: RoomManagerRequestHandler.ProcessBufferedRoomEvent()
[10:14:22] [546] [140.0479] [Log] [Unity] [RoomLoad.RoomManager] RoomOperationRequestSerialization.Deserialize(Google.Protobuf.ByteString, CompletionMark, Invalid, 0, (Null))
cut: Broken pipe (os error 32)
cut: write error: Broken pipe

--- workflows with launch/patch/release in name
build-mobile-launchers.yml
bump-patch-2026.yml
diagnose-android-native-launch.yml
launcher-ui-screenshots.yml
test-march2026-launch.yml
