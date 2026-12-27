# audit2 failover code
--- Patches.cpp 840-960
        }
        if (mismatched) {
            *mismatched = nullptr;
        }
        if (actual) {
            *actual = nullptr;
        }
        return false;
    }

    // ---- Request-budget cuts (port of plugin RequestBudgetPatch, 4b948d6) ----
    // The 2026 client has no BepInEx plugin, so the same cuts live here at
    // the BestHTTP SendRequest/CallCallback hooks:
    //  1. Presence heartbeat: the client POSTs /player/heartbeat every
    //     ~15-30s; the server only echoes stored presence (TTL 900s), so
    //     beats inside HeartbeatMinIntervalSeconds (default 120) are
    //     answered locally by replaying the last real response object.
    //     Unlike the plugin we cannot read auth/body here (no verified
    //     offsets), so a presence change can lag up to the interval.
    //  2. Static bootstrap GETs (nameserver doc, /api/config/*,
    //     gameconfigs, islanded versions, voice config) replayed within
    //     the workers' own Cache-Control TTLs. Version-check and
    //     per-account routes are never cached.
    //  3. img/cdn images replayed from a session cache (the plugin's
    //     disk cache cannot be reproduced without verified HTTPResponse
    //     construction offsets; reusing the real response object avoids
    //     fabricating one).
    // Generic in-flight GET dedupe and the client-command poll are
    // plugin-only (2026 has no command poll; method type has no verified
    // offset here). Everything fails open: any doubt forwards the
    // original request untouched. A cached response pointer is only
    // replayed after revalidating its class, status and exact body
    // bytes against the copy taken at capture, so a collected/reused
    // object is detected and the request goes to the network instead.
    struct BudgetEntry {
        void* response = nullptr;
        void* klass = nullptr;
        std::vector<char> body;
        ULONGLONG tick = 0;
        int ttlSeconds = 0;
    };
    static std::mutex budgetLock;
    static std::map<std::string, BudgetEntry> budgetCache;
    static size_t budgetBytes = 0;
    static long budgetReplayed = 0;

    // ---- Mid-session failover ----
    // Launch routing only picks the primary domain once; if it starts
    // failing mid-session (quota/block), nothing rerouted and the session
    // died. Count consecutive transport/server failures on service-domain
    // candidates (Network::IsFailoverCandidate: img/cdn/ai excluded) and
    // latch process-wide once at least 3 failures span at least 2 distinct
    // service labels, so one worker's 5xx (e.g. an econ queue 503) cannot
    // split-brain the session while a domain-wide outage still latches.
    // A status below 400 proves the domain answered and resets the streak;
    // 4xx neither counts nor resets. The failed request itself is never
    // replayed: the client's next action/retry is the first failover
    // request, including a future /connect/token mint and ns.rec.net
    // re-discovery. BudgetReplay calls callbackOriginal directly, so local
    // replays never reach Callback and cannot reset the streak. An already
    // open SignalR hub socket is not BestHTTP and stays on the primary
    // domain until the client reconnects; its next negotiate is HTTP and
    // moves. Live push may therefore lag until reconnect/relaunch.
    static std::mutex failoverLock;
    static int cfFailStreak = 0;
    static std::set<std::string> cfFailLabels;
    static std::atomic<bool> failedOver{false};
    static void ObserveFailover(const std::string& url, int status) {
        if (failedOver.load(std::memory_order_relaxed) || !networkConfig.IsFailoverCandidate(url)) {
            return;
        }
        bool latched = false;
        {
            std::lock_guard<std::mutex> guard(failoverLock);
            if (failedOver.load(std::memory_order_relaxed)) {
                return;
            }
            if (status == -1 || status == 0 || status >= 500) {
                ++cfFailStreak;
                RR::Config::Url parsed;
                if (RR::Config::ParseUrl(url, parsed)) {
                    cfFailLabels.insert(RR::Config::Network::FirstLabel(parsed.host));
                }
                if (cfFailStreak >= 3 && cfFailLabels.size() >= 2) {
                    failedOver.store(true, std::memory_order_release);
                    latched = true;
                }
            } else if (status > 0 && status < 400) {
                cfFailStreak = 0;
                cfFailLabels.clear();
            }
        }
        if (latched) {
            Log("[FAILOVER] Cloudflare failing mid-session; future requests -> CMO %s (failed requests not "
                "replayed)",
                networkConfig.failoverHost.c_str());
        }
    }

    static std::string BudgetPath(const std::string& url, RR::Config::Url& parsed) {
        if (!RR::Config::ParseUrl(url, parsed)) {
            return std::string();
        }
        std::string path = url.substr(parsed.authorityEnd);
        const auto cut = path.find_first_of("?#");
        if (cut != std::string::npos) {
            path.resize(cut);
        }
        return path;
    }
    static std::string FirstLabel(const std::string& host) {
        const auto dot = host.find('.');
        return dot == std::string::npos ? host : host.substr(0, dot);
    }
    // TTL seconds when this URL is budget-cacheable, else 0.
    static int BudgetTtl(const std::string& url) {
        RR::Config::Url parsed;
        const std::string path = BudgetPath(url, parsed);
        if (parsed.host.empty()) {
            return 0;
        }
--- Patches.cpp 1090-1190
        QuitFix::Start();
        TextFix::Start();
        // Radio (Update 50): default OFF. Start() only reads
        // FLUXREC_ENABLE_RADIO / FLUXREC_DISABLE_RADIO / radio.txt; if
        // enabled it chains into Ultra's pump and installs its own
        // Button.Press click hook. No resolution, card, or stream work
        // happens here or on the loading path when disabled.
        Themes::Radio::Start();
        // Preserve the client's Uri type and constructor semantics. Replacing
        // the managed reference also requires IL2CPP's write barrier; a raw field
        // store alone can make the new object invisible to the collector.
        // C++ catch contains C++ failures here, not access violations under /EHsc.
        try {
            auto field = reinterpret_cast<void**>(reinterpret_cast<uintptr_t>(request) +
                                                  RR::Offsets::HTTPRequest::Uri);
            if (request && *field) {
                std::string url;
                if (StringUtf8(uriString(*field, nullptr), url)) {
                    TextFix::OnHttpRequest(url.c_str());
                    // Snapshot the latch and candidacy before rewriting: a
                    // concurrent latch must not split this request between
                    // the primary rewrite and the failover budget rule, and
                    // the rewritten failover URL is no longer a candidate.
                    const bool latched = failedOver.load(std::memory_order_acquire);
                    const bool failoverCandidate = networkConfig.IsFailoverCandidate(url);
                    const bool rewritten = networkConfig.Rewrite(url, latched);
                    if (rewritten) {
                        void* value = stringNew(url.c_str());
                        void* replacement = objectNew(objectClass(*field));
                        if (value && replacement) {
                            uriCtor(replacement, value, nullptr);
                            *field = replacement;
                            writeBarrier(field, replacement);
                            LogVerbose("[HTTP] redirected configured endpoint");
                        }
                    }
                    // Paths, queries and headers may contain account data.
                    RR::Config::Url parsed;
                    if (RR::Config::ParseUrl(url, parsed)) {
                        LogVerbose("[HTTP] host=%s", parsed.host.c_str());
                    }
                    Themes::DevOnly::Capture(request, url);
                    // Once latched, never answer a service candidate from
                    // the primary-domain cache: a heartbeat replay would
                    // mask presence on the failover host and a static
                    // replay would serve a discovery doc naming primary
                    // hosts. The request goes to the failover host instead.
                    if (!(latched && failoverCandidate) && BudgetReplay(request, url)) {
                        return request;
                    }
                }
            }
        } catch (...) {
            LogVerbose("[HTTP] rewrite failed; request forwarded");
        }
        return sendOriginal(request, method);
    }
    // TargetUri +0x20 is verified by the runtime field capture. Keep the client's
    // original certificate policy for hosts outside the configured service domain.
    static void Certificate(void* instance, void* certificate, void* method) {
        try {
            void* uri = *reinterpret_cast<void**>(reinterpret_cast<uintptr_t>(instance) +
                                                  RR::Offsets::TlsAuthentication::TargetUri);
            std::string url;
            if (uri && StringUtf8(uriString(uri, nullptr), url) && networkConfig.disableCertificatePinning &&
                networkConfig.Owns(url)) {
                return;
            }
        } catch (...) {
            Log("[TLS] target unreadable; original policy retained");
        }
        certificateOriginal(instance, certificate, method);
    }
    static void Callback(void* request, void* method) {
        try {
            auto address = reinterpret_cast<uintptr_t>(request);
            if (!request) {
                callbackOriginal(request, method);
                return;
            }
            auto response = *reinterpret_cast<uintptr_t*>(address + RR::Offsets::HTTPRequest::Response);
            auto uri = *reinterpret_cast<void**>(address + RR::Offsets::HTTPRequest::Uri);
            std::string url;
            if (uri && StringUtf8(uriString(uri, nullptr), url)) {
                const int status =
                    response ? *reinterpret_cast<int*>(response + RR::Offsets::HTTPResponse::StatusCode) : -1;
                LogVerbose("[Response] status=%d", status);
                ObserveFailover(url, status);
                BudgetCapture(url, reinterpret_cast<void*>(response), status);
                // Endpoint inventory: log each distinct (status, host+path) once, with
                // digits masked and the query dropped, so missing/failing RecNet calls
                // can be diffed against the server routes without leaking account data.
                {
                    static std::mutex seenLock;
                    static std::map<std::string, bool> seen;
                    std::string key = url.substr(0, url.find('?'));
                    const auto scheme = key.find("://");
                    if (scheme != std::string::npos) {
                        key = key.substr(scheme + 3);
                    }
                    for (auto& ch : key) {
--- bepinex cf_game_route_with_failover
game/installer/src/failover.rs:282:pub(crate) fn cf_game_route_with_failover(
game/installer/src/failover.rs:441:/// (v1.1.90, `cf_game_route_with_failover`) except one: a CMO that
game/installer/src/failover.rs:452:    let cf = cf_game_route_with_failover(cf_ns_host, cmo_base);
game/installer/src/failover.rs:679:        let armed = cf_game_route_with_failover(ns, Some(DEFAULT_CMO_API_BASE));
game/installer/src/failover.rs:685:            cf_game_route_with_failover(ns, Some("https://VM-Server.MadeByCMO.com:443"))
game/installer/src/failover.rs:692:            cf_game_route_with_failover(ns, Some("https://xripo-ripoteam.workers.dev"))
game/installer/src/failover.rs:721:                cf_game_route_with_failover(ns, cmo).failover_host,
game/installer/src/bepinex.rs:186:            Err(_) => crate::failover::cf_game_route_with_failover(
game/installer/src/bepinex.rs:219:        &crate::failover::cf_game_route_with_failover(
game/installer/src/failover.rs:28://!   `failover_host` (the resolved CMO host) into 2026patch.ini as
game/installer/src/failover.rs:203:/// invent hosts that do not exist. `failover_host` is the mid-session
game/installer/src/failover.rs:212:    pub(crate) failover_host: String,
game/installer/src/failover.rs:246:        failover_host: String::new(),
game/installer/src/failover.rs:256:fn valid_failover_hostname(host: &str) -> bool {
game/installer/src/failover.rs:275:/// `failover_host` is the bare CMO host when CMO is configured, else
game/installer/src/failover.rs:306:    if valid_failover_hostname(&host)
game/installer/src/failover.rs:310:        route.failover_host = host;
game/installer/src/failover.rs:327:        failover_host: String::new(),
game/installer/src/failover.rs:481:            disarmed.failover_host = String::new();
game/installer/src/failover.rs:661:        assert_eq!(cf.failover_host, "");
game/installer/src/failover.rs:669:        assert_eq!(cmo.failover_host, "");
game/installer/src/failover.rs:676:    fn cf_route_failover_host_arms_only_for_valid_cmo() {
game/installer/src/failover.rs:680:        assert_eq!(armed.failover_host, "vm-server.madebycmo.com");
game/installer/src/failover.rs:686:                .failover_host,
game/installer/src/failover.rs:693:                .failover_host,
game/installer/src/failover.rs:721:                cf_game_route_with_failover(ns, cmo).failover_host,
game/installer/src/failover.rs:802:        assert_eq!(route.failover_host, "");
game/installer/src/failover.rs:809:        assert_eq!(route.failover_host, "vm-server.madebycmo.com");
game/installer/src/failover.rs:838:        assert_eq!(route.failover_host, "");
game/installer/src/failover.rs:862:        assert_eq!(route.failover_host, "");
game/installer/src/failover.rs:865:        assert_eq!(route.failover_host, "");
game/installer/src/bepinex.rs:39:        &route.failover_host,
game/installer/src/bepinex.rs:47:/// `failover_host` (v1.1.90) is the native patch's mid-session latch
game/installer/src/bepinex.rs:57:    failover_host: &str,
game/installer/src/bepinex.rs:83:        failover_host,
game/installer/src/bepinex.rs:84:        if failover_host.is_empty() {
game/installer/src/bepinex.rs:195:            if route.failover_host.is_empty() {
game/installer/src/bepinex.rs:198:                &route.failover_host
game/installer/src/bepinex.rs:267:        &route.failover_host,
