# speed audit 1 Sat Dec 26 10:38:15 UTC 2026

## rrflux head
ac6c19fd Add agent-lab workflow
2488131b Add upload-android204-gofile workflow
8ae235d9 budget204 add iOS outfit bundles
50d5b89c Add budget204 single-apk workflow (fused asset packs)
e95da953 Add workflow to upload Android APK to Gofile
c578bad6 Add publish Android budget203 workflow
98dff969 Add agent-phone-diag195 workflow
eec137d3 vm-server rooms: Roles on room detail reads, ?id=/?name= detail form (CMO parity)

## patch submodule head
dba252e Mid-session failover: latch to FailoverHost when service domain fails after launch
facdc1c Radio v88 fix: forward-declare MaybePreExtractFirstParts before ScanLocalRadioFiles (C3861)
2319ac4 Radio v88: instant station switch, no freeze (15s parts, local cache extract, speculative prefetch, keep-playing)
836f0f5 Request-budget cuts: heartbeat throttle + static/image session cache (v1.1.82)
b34c9b2 UiFix: bound tab-hide widening retries to stop per-tick UI overhead (v1.1.78)
e4e51ee Radio: validate local pack file sizes + URL-encode local paths (v1.1.76)

## failover code (Patches.cpp)
886:    // ---- Mid-session failover ----
890:    // candidates (Network::IsFailoverCandidate: img/cdn/ai excluded) and
896:    // replayed: the client's next action/retry is the first failover
903:    static std::mutex failoverLock;
907:    static void ObserveFailover(const std::string& url, int status) {
908:        if (failedOver.load(std::memory_order_relaxed) || !networkConfig.IsFailoverCandidate(url)) {
913:            std::lock_guard<std::mutex> guard(failoverLock);
933:            Log("[FAILOVER] Cloudflare failing mid-session; future requests -> CMO %s (failed requests not "
935:                networkConfig.failoverHost.c_str());
1111:                    // the primary rewrite and the failover budget rule, and
1112:                    // the rewritten failover URL is no longer a candidate.
1114:                    const bool failoverCandidate = networkConfig.IsFailoverCandidate(url);
1134:                    // mask presence on the failover host and a static
1136:                    // hosts. The request goes to the failover host instead.
1137:                    if (!(latched && failoverCandidate) && BudgetReplay(request, url)) {
1177:                ObserveFailover(url, status);

## cache mentions (Patches.cpp)
67:        FlushInstructionCache(GetCurrentProcess(), gate, sizeof(code));
97:        // request and updates the relationship cache through its native promise.
280:            // friendship without an acceptance step. Cache updates stay native.
861:    //     the workers' own Cache-Control TTLs. Version-check and
862:    //     per-account routes are never cached.
863:    //  3. img/cdn images replayed from a session cache (the plugin's
864:    //     disk cache cannot be reproduced without verified HTTPResponse
870:    // original request untouched. A cached response pointer is only
882:    static std::map<std::string, BudgetEntry> budgetCache;
954:    // TTL seconds when this URL is budget-cacheable, else 0.
1014:        auto existing = budgetCache.find(url);
1015:        if (existing != budgetCache.end()) {
1017:            budgetCache.erase(existing);
1020:        while (budgetCache.size() >= 256 || budgetBytes + body.size() > 64u * 1024 * 1024) {
1021:            auto oldest = budgetCache.begin();
1022:            for (auto it = budgetCache.begin(); it != budgetCache.end(); ++it) {
1027:            if (oldest == budgetCache.end()) {
1031:            budgetCache.erase(oldest);
1040:        budgetCache.emplace(url, std::move(entry));
1050:            auto found = budgetCache.find(url);
1051:            if (found == budgetCache.end()) {
1064:                budgetCache.erase(found);
1070:                budgetCache.erase(found);
1133:                    // the primary-domain cache: a heartbeat replay would
1201:                // 20260323.14 caches case detail and run category lists separately.
1204:                // both native caches before delivering the completion to the UI.
1217:                    LogVerbose("[TCM] successful %s invalidated case, run and plan caches", action.c_str());

## patch files lines
   326 game/patch-2026/2026Patch/src/RR/Patching/DevOnly.inc
    80 game/patch-2026/2026Patch/src/RR/Patching/ForceUltra.inc
  1505 game/patch-2026/2026Patch/src/RR/Patching/Patches.cpp
    12 game/patch-2026/2026Patch/src/RR/Patching/Patches.h
  2822 game/patch-2026/2026Patch/src/RR/Patching/Radio.inc
  2399 game/patch-2026/2026Patch/src/RR/Patching/Themes.inc
    57 game/patch-2026/2026Patch/src/RR/Patching/UiDiscovery.inc
   205 game/patch-2026/2026Patch/src/RR/Patching/UiRuntime.inc
  1375 game/patch-2026/2026Patch/src/RR/Patching/UltraGraphics.inc
  8781 total

## rooms routes

## server api dirs
accounts
ai
api
auth
cards
cdn
chat
clubs
commerce
datacollection
discovery
econ
img
leaderboard
link
lists
match
moderation
mono
notify
ns
platformnotifications
playersettings
roomcomments
rooms
storage
videos
www

## live timings (curl from runner)
200 0.117702s 1940B https://ns.ripo-ripoteam.workers.dev/
{"Accounts":"https://accounts.ripo-ripoteam.workers.dev","AI":"https://ai.ripo-ripoteam.workers.dev","API":"https://api.ripo-ripoteam.worker
404 0.266201s 49B https://rooms.ripo-ripoteam.workers.dev/rooms/47
{"success":false,"error":{"message":"not found"}}
200 0.218562s 2B https://rooms.ripo-ripoteam.workers.dev/rooms?id=47
{}
404 0.300575s 49B https://api.ripo-ripoteam.workers.dev/api/config/v1
{"success":false,"error":{"message":"not found"}}
200 0.237372s 311B https://accounts.ripo-ripoteam.workers.dev/account/1
{"accountId":1,"username":"Coach","displayName":"Coach","profileImage":"profile/2026-10-18/052f0032-9c1a-48ef-8b23-524ec3e5eed3.jpg","banner
200 0.404493s 1596B https://vm-server.madebycmo.com/
{"Accounts":"https://vm-server.madebycmo.com","AI":"https://vm-server.madebycmo.com","API":"https://vm-server.madebycmo.com","Auth":"https:/
404 0.319337s 40B https://vm-server.madebycmo.com/rooms/47
{"success":false,"error":"no such room"}
