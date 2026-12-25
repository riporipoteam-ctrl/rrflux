# v0.3.5 trigger
2026-12-18T17:27:09Z v1.1.57 build trigger
2026-12-18T17:38:15Z v1.1.58 hotfix trigger
2026-12-18T17:45:40Z v1.1.59 trigger
2026-12-18T17:55:54Z v1.1.60 trigger
v1.1.61: drop Goldberg gbe.7z download (embedded clean-room emulator only), user-level install (no UAC/PowerShell prompt), in-launcher sign-in/sign-up + settings sync
v1.1.62: fix radio skip/back-to-OST (freeze native Radio while station buffers, capture native volume before muting) and installer downloading no game files (complete-client check before patch-only path, LOCALAPPDATA fallback for non-writable install dirs, setup.log)
v1.1.62 build trigger
v1.1.63: installer uses only the verified 2026 client archive (wrong-build HF mirror removed + archive fingerprints checked before extract), full download when missing, in-place update when complete, add-only-missing-files repair when a file is missing, launcher/play/verify route missing files through repair
v1.1.63 build trigger

v1.1.64: stop Play/launch re-downloading the full 4.5 GB game after install (root steam_appid.txt is launcher-managed and excluded from the client manifest/repair), faster archive download (32 segments, 8 concurrent ranges)
v1.1.64 build trigger

v1.1.65: faster + reliable launch (cached verified-file stamp skips re-hashing game DLLs every Play; single injector spawn + in-process ready wait; stale-injector handshake fix + 120s injector watchdog); login picker/login fixes (fresh PC with no saved account goes to login form, shared emulator Steam ID no longer exposes other accounts); Customize performance (cached avatar item catalogue lookup) and tolerant avatar/outfit save parsing
v1.1.65 build trigger


v1.1.66: instant launch + responsive launcher (native patch fingerprint cache so injector/2026patch stop SHA-256 hashing game DLLs every launch; cached manifest check + fast smart-repair; bounded update check/branding on launch; only animated views repaint) and server: new accounts stay in Orientation when the client asks for its dorm
v1.1.66 build trigger


v1.1.67: radio keeps playing in background/AFK (Win32 window timer drives the pump + no per-tick FindObjects scene scan), new accounts get all 9 Flux stations on the shorter 8/41-track native radio list, settings toggles refresh immediately via durable hub push, SocialOrientation resolves to canonical room 46 (no more orientation loop), new-account loading label says Orientation, Watch/Play feeds drop bulky SubRooms blobs so cards/images load smoothly, dorm matchmaking only keeps brand-new signups in Orientation
v1.1.67 build trigger

v1.1.67 launcher build trigger (patch c8ddf2e)


v1.1.68: radio works for every player and on low-end laptops/VR/background - fix station restart loop on shorter 8-track/new-account radio lists (raw track mapping), extend every Radio prop in every room + scene-unload reset, pump radio independent of window focus/Ultra faults (background timer pumps even idle), retry transient stream request failures, raise Windows timer resolution only while a station plays
v1.1.68 build trigger

v1.1.69: radio self-heal - restore stream clip if native radio hijacks the AudioSource, underrun/stuck-silence auto-recovery from the next 60s part, faster prefetch/buffer timeouts, re-adopt radios returning after room loads
v1.1.69 build trigger

v1.1.70: radio stutter/random-stop fixes (progress-based buffer/prefetch timeouts so slow links finish instead of restarting, keep in-flight prefetch during underrun/silence watchdogs, resume immediately when part lands), lag/loading fix (Radio full-scene scan throttled 4s/2.5s instead of 0.5-1s), Challenges Limited Time tab hidden + redirect no longer stops after 5 tries, launcher leftover text cleanup
v1.1.70 build trigger

v1.1.71: low-end/laptop performance - launcher caches GDI+ contexts + reuses backbuffer/chrome layer, lazy carousel decode, longer injector startup wait; patch: radio pump/scan throttled (fewer IL2CPP polls, sparse full-scene scans)
v1.1.71 build trigger
hotfix v1.1.72: instant settings/event create/likes sync, fresh caches, client discovery alias deploy
v1.1.73: local radio pack in install/Radio, patch plays bundled full station files (looping, no chunk stops) + stream fallback
v1.1.74: local radio files build fix (partCount scope)

v1.1.75: challenges fix - Limited Time tab actually removed on the 2026 RRUI tabs (whole tab cell hidden even without a UnityEngine.UI Button/Toggle, plural/cased label matching), Limited Time page deactivated instead of endless redirect, and the runaway Daily auto-redirect loop removed (it pressed Daily every second while the tab row existed)
v1.1.75 build trigger

v1.1.90: mid-session failover armed from launcher (FailoverHost + MidSessionFailover in 2026patch.ini on Cloudflare route; native patch latches future requests to CMO if Cloudflare fails after launch)
v1.1.90 build trigger
