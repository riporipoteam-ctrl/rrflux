# audit6: startup 82s gap + empty/malformed responses
--- first Exception block
line=267
  at System.Threading.Tasks.TaskCompletionSource`1[TResult].TrySetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 
  at RecRoom.Async.UVYHELVLCUI+LazyInitCallbackList`1+CallbackEntry[T].Invoke (T payload) [0x00000] in <00000000000000000000000000000000>:0 
  at RecRoom.Async.UVYHELVLCUI+LazyInitCallbackList`1[T].Invoke (T value) [0x00000] in <00000000000000000000000000000000>:0 
  at RecRoom.Async.CWUHNXNCXSC`1[a].Complete (a payload) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.ContinuationTaskFromResultTask`1[TAntecedentResult].InnerInvoke () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task.Execute () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.ExecutionContext.RunInternal (System.Threading.ExecutionContext executionContext, System.Threading.ContextCallback callback, System.Object state, System.Boolean preserveSyncCtx) [0x00000] in <0000000000000000
  at System.Threading.Tasks.Task.ExecuteWithThreadLocal (System.Threading.Tasks.Task& currentTaskSlot) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task.ExecuteEntry (System.Boolean bPreventDoubleExecution) [0x00000] in <00000000000000000000000000000000>:0 
  at Unity.WebRTC.ExecutableUnitySynchronizationContext+WorkRequest.Invoke () [0x00000] in <00000000000000000000000000000000>:0 
  at UnityEngine.UnitySynchronizationContext.Exec () [0x00000] in <00000000000000000000000000000000>:0 
Uploading Crash Report
RecNetMalformedResponseException: Response was empty
  at RecNet.RGBOOBRDHEB.AIYNPFIEYFY[T] (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1[TResult].Start[TStateMachine] (TStateMachine& stateMachine) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB.AIYNPFIEYFY[T] (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB+TZATELUBAOF`1[a].MUKIUKVCLOC (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1[TResult].Start[TStateMachine] (TStateMachine& stateMachine) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB+TZATELUBAOF`1[a].MUKIUKVCLOC (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB.YGADVOMHRVJ[TResponse] (System.Func`2[T,TResult] a, System.Threading.CancellationToken b) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.ExecutionContext.RunInternal (System.Threading.ExecutionContext executionContext, System.Threading.ContextCallback callback, System.Object state, System.Boolean preserveSyncCtx) [0x00000] in <0000000000000000
  at System.Runtime.CompilerServices.AsyncMethodBuilderCore+MoveNextRunner.Run () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.AwaitTaskContinuation.RunCallback (System.Threading.ContextCallback callback, System.Object state, System.Threading.Tasks.Task& currentTask) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.SynchronizationContextAwaitTaskContinuation.Run (System.Threading.Tasks.Task ignored, System.Boolean canInlineContinuationTask) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task.FinishContinuations () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task`1[TResult].TrySetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1[TResult].SetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.Core.OOLFEOLDQTG (System.Net.Http.HttpMethod a, RecNet.Service b, System.String c, System.Action`1[T] configureRequest, System.Collections.Generic.Queue`1[T] d, System.Nullable`1[T] e, System.Boolean f, RecNet.Core+OnD
  at System.Threading.ExecutionContext.RunInternal (System.Threading.ExecutionContext executionContext, System.Threading.ContextCallback callback, System.Object state, System.Boolean preserveSyncCtx) [0x00000] in <0000000000000000
  at System.Runtime.CompilerServices.AsyncMethodBuilderCore+MoveNextRunner.Run () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.AwaitTaskContinuation.RunCallback (System.Threading.ContextCallback callback, System.Object state, System.Threading.Tasks.Task& currentTask) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.SynchronizationContextAwaitTaskContinuation.Run (System.Threading.Tasks.Task ignored, System.Boolean canInlineContinuationTask) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task.FinishContinuations () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task`1[TResult].TrySetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.TaskCompletionSource`1[TResult].TrySetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 

--- lines t=8..12
[10:12:11] [1] [8.7528] [Log] [Default] Applied GAMEPAD Control Scheme: DEFAULT, Gamepad: 
[10:12:11] [1] [9.0078] [Log] [Unity] RenderGraph is now disabled.
[10:12:11] [1] [9.0144] [Log] [Unity] MCluster RenderPipeline Constructor(False)
[10:12:12] [5] [9.7201] [Warning] [Unity | Warning] Your project uses a scriptable render pipeline. You can use Camera.stereoTargetEye only with the built-in renderer.
[10:12:12] [6] [10.2709] [Log] [Unity] useNewLightBinning = No
[10:12:13] [8] [10.7661] [Log] [Default] Enabled log paths:
[10:12:13] [8] [10.7663] [Log] [Default] GLOBAL_ENABLE,
[10:12:13] [8] [10.7664] [Log] [Default] Expanded logs:
[10:12:13] [8] [10.7667] [Log] [Default] - 
[10:12:13] [8] [10.7668] [Log] [Default] Validation:
[10:12:13] [8] [10.7669] [Log] [Unity] [] LOG IS ENABLED
[10:12:13] [8] [10.7669] [Log] [Unity] [Network.TachyonClient] LOG IS ENABLED
[10:12:13] [8] [10.7670] [Log] [Unity] [Network.DissonanceLogs] LOG IS ENABLED
[10:12:13] [8] [10.7671] [Log] [Unity] [] LOG IS ENABLED
[10:12:13] [8] [10.7672] [Log] [Unity] [Audio] LOG IS ENABLED
[10:12:13] [8] [10.7673] [Log] [Unity] [Platform] LOG IS ENABLED
[10:12:13] [8] [10.7673] [Log] [Unity] [] LOG IS ENABLED
[10:12:13] [8] [10.7674] [Log] [Unity] [Economy.Player.AvatarItemEffectManager] LOG IS ENABLED
[10:12:13] [8] [10.7675] [Log] [Unity] [Economy.Player.RoomAvatarItemEffectManager] LOG IS ENABLED
[10:12:13] [8] [10.7676] [Log] [Unity] [] LOG IS ENABLED
[10:12:13] [8] [10.7677] [Log] [Default] You should see 10 log lines of 'LOG IS ENABLED' for the various logs
[10:12:13] [10] [10.9489] [Log] [Default] Applied GAMEPAD Control Scheme: DEFAULT, Gamepad: 
[10:12:13] [11] [11.1054] [Log] [Default] Applied KEYBOARD_MOUSE Control Scheme: DEFAULT, Gamepad: NONE

--- lines t=90..102
[10:13:36] [350] [94.5597] [Exception] [Unity | Error] Response was empty
[10:13:37] [352] [95.5107] [Log] [Unity] [Network.DissonanceLogs] [Dissonance:Recording] (18:13:37.853) VoiceSettings: Saved Pref Dissonance_Audio_Quality = Highest
[10:13:37] [352] [95.5115] [Log] [Unity] [Network.DissonanceLogs] [Dissonance:Recording] (18:13:37.854) VoiceSettings: Saved Pref Dissonance_Audio_BgDenoise_Enabled = 1
[10:13:37] [352] [95.5118] [Log] [Unity] [Network.DissonanceLogs] [Dissonance:Recording] (18:13:37.854) VoiceSettings: Saved Pref Dissonance_Audio_Duck_Amount = 1
[10:13:37] [352] [95.5120] [Log] [Unity] [Network.DissonanceLogs] [Dissonance:Recording] (18:13:37.854) VoiceSettings: Saved Pref Dissonance_Audio_Aec_Suppression_Amount = 0
[10:13:37] [352] [95.5121] [Log] [Unity] [Network.DissonanceLogs] [Dissonance:Recording] (18:13:37.854) VoiceSettings: Saved Pref Dissonance_Audio_Aecm_Routing_Mode = -1
[10:13:37] [352] [95.5123] [Log] [Unity] [Network.DissonanceLogs] [Dissonance:Recording] (18:13:37.854) VoiceSettings: Saved Pref Dissonance_Audio_Aecm_Comfort_Noise = 0
[10:13:38] [352] [96.1995] [Exception] [Unity | Error] Malformed Response: '{}'
[10:13:43] [360] [101.1934] [Exception] [Unity | Error] Malformed Response: '{}'

--- Malformed Response blocks
  at System.Threading.Tasks.TaskCompletionSource`1[TResult].TrySetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.FOIOSBRLQPI+QFBGQNJPUOS.RKHMMYKOXZK (RecNet.FOIOSBRLQPI a, RecNet.XJAFUXFVGPU res) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.KYWGTEMIXKR+NLDLYKSERBN.SCRUXREIHCM (BestHTTP.HTTPRequest a, BestHTTP.HTTPResponse b) [0x00000] in <00000000000000000000000000000000>:0 
  at BestHTTP.HTTPRequest.CallCallback () [0x00000] in <00000000000000000000000000000000>:0 
  at BestHTTP.ConnectionBase.HandleCallback () [0x00000] in <00000000000000000000000000000000>:0 
  at BestHTTP.HTTPManager.OnUpdate () [0x00000] in <00000000000000000000000000000000>:0 
Rethrow as RecNetMalformedResponseException: Malformed Response: '{}'
  at RecNet.RGBOOBRDHEB.AIYNPFIEYFY[T] (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1[TResult].Start[TStateMachine] (TStateMachine& stateMachine) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB.AIYNPFIEYFY[T] (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB+<>c__44`1[TResponse].WDXTMYIEGJT (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1[TResult].Start[TStateMachine] (TStateMachine& stateMachine) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB+<>c__44`1[TResponse].WDXTMYIEGJT (RecNet.XJAFUXFVGPU a) [0x00000] in <00000000000000000000000000000000>:0 
  at RecNet.RGBOOBRDHEB.YGADVOMHRVJ[TResponse] (System.Func`2[T,TResult] a, System.Threading.CancellationToken b) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.ExecutionContext.RunInternal (System.Threading.ExecutionContext executionContext, System.Threading.ContextCallback callback, System.Object state, System.Boolean preserveSyncCtx) [0x00000] in <0000000000000000
  at System.Runtime.CompilerServices.AsyncMethodBuilderCore+MoveNextRunner.Run () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.AwaitTaskContinuation.RunCallback (System.Threading.ContextCallback callback, System.Object state, System.Threading.Tasks.Task& currentTask) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.SynchronizationContextAwaitTaskContinuation.Run (System.Threading.Tasks.Task ignored, System.Boolean canInlineContinuationTask) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task.FinishContinuations () [0x00000] in <00000000000000000000000000000000>:0 
  at System.Threading.Tasks.Task`1[TResult].TrySetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 
  at System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1[TResult].SetResult (TResult result) [0x00000] in <00000000000000000000000000000000>:0 

--- distinct exception messages (first line only)
     97 [Exception] [Unity | Error] HTTP Error 404
      5 [Exception] [Unity | Error] Malformed Response: '{}'
      2 [Exception] [Unity | Error] Malformed Response: '{"room":{"RoomId":53,"id":53,"Name":"@FluxTester42's Dorm","name":"@Flu
      2 [Exception] [Unity | Error] Failed to check room ban
      2 [Exception] [Unity | Error] An error occurred
      1 [Exception] [Unity | Error] Response was empty
      1 [Exception] [Unity | Error] Malformed Response: '[]'
      1 [Exception] [Unity | Error] HTTP Error 401
      1 Exception: [10:21:40] [1298] [1610.2728] [Exception] [Unity | Error] Object reference not set to an instance of an objec
      1 Exception: [10:21:40] [1298] [1610.0686] [Exception] [Unity | Error] NullReferenceException: Object reference not set to
      1 Exception: [10:20:46] [1053] [1529.7827] [Exception] [Unity | Error] Object reference not set to an instance of an objec
      1 Exception: [10:20:45] [1053] [1529.4658] [Exception] [Unity | Error] NullReferenceException: Object reference not set to
      1 Exception: [10:20:33] [990] [1513.1125] [Exception] [Unity | Error] NullReferenceException: Object reference not set to 
      1 Exception: [10:20:23] [901] [501.0055] [Exception] [Unity | Error] Object reference not set to an instance of an object.
