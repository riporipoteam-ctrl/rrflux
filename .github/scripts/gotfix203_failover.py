# gotfix203: Android CF -> CMO failover (budget build 203).
#
# Runs last in the budget workflow, after gotfix201_budget.py, so its
# anchors match the post-budget fluxrec_runtime.cpp (the diag/budget202
# fluxrec_runtime.final.cpp shape). Mirrors the PC contract
# (game/plugin-src/Patches/SendRequestPatch.cs mid-session latch +
# launcher choose_game_ns_host):
#   - Cloudflare primary, byte-identical rewrites while CF answers.
#   - After 3 consecutive CF game-host outcomes of 5xx / no-response,
#     latch: FUTURE requests to *.ripo-ripoteam.workers.dev move to the
#     single CMO origin https://vm-server.madebycmo.com (path-routed,
#     discovery labels all that origin). Failed requests are never
#     replayed; the client's own next request/retry is the first CMO one.
#   - Cold start with CF down: ns.rec.net failures count toward the
#     latch, so the next nameserver retry goes to the CMO origin and
#     discovery returns CMO labels for every service.
#   - Excluded, exactly like PC: img/cdn (bytes stay on CF), ai
#     (Roomie is CF-only), wss (SignalR notify stays CF), and
#     /connect/token (held JWT is verified by CMO via shared secret;
#     no mid-session re-mint churn). A CMO discovery route still mints
#     on CMO naturally because the Auth label is the CMO origin.
#   - CMO keeps https (valid cert for vm-server.madebycmo.com); only
#     the existing CF workers.dev downgrade to http is preserved.
#   - Kill switch: files/fluxrec_nofailover marker disables latch and
#     rewrite (same pattern as fluxrec_noredirect). No VPN change is
#     needed on this path: the hook rewrites in-process and the CMO
#     host is reached directly by name.
# Catalog/snow are server-side and untouched.

p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()


def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:80]))
    s = s.replace(old, new, 1)


if 'flux_fo_latched' in s:
    print('gotfix203 failover already applied')
else:
    # 1. Failover state + outcome tracking, hooked into CallCallback.
    rep(
        """static void hook_call_callback(void *request) {
    if (original_call_callback) original_call_callback(request);
    flux_budget_capture(request);
}""",
        r"""// ---- gotfix203: CF -> CMO failover latch (PC parity) ----
static std::mutex flux_fo_lock;
static int flux_fo_streak = 0;
static bool flux_fo_latched = false;
static std::map<void *, std::string> flux_fo_pending;
static const char *flux_fo_cmo_host = "vm-server.madebycmo.com";

static bool flux_fo_is_cf_game_host(const std::string &host) {
    static const std::string suffix = ".ripo-ripoteam.workers.dev";
    if (host.size() <= suffix.size() ||
        host.compare(host.size() - suffix.size(), suffix.size(), suffix) != 0) return false;
    const std::string label = host.substr(0, host.size() - suffix.size());
    return label != "img" && label != "cdn" && label != "ai" &&
           label.find('.') == std::string::npos;
}

static bool flux_fo_disabled() {
    return access("/data/data/com.AgainstGravity.RecRoom/files/fluxrec_nofailover", F_OK) == 0;
}

static bool flux_fo_is_latched() {
    std::lock_guard<std::mutex> guard(flux_fo_lock);
    return flux_fo_latched;
}

static void flux_fo_remember(void *request, const std::string &url) {
    if (!request || !response_field || !status_field) return;
    std::string host, path;
    if (!flux_parse_host_path(url, host, path)) return;
    if (!flux_fo_is_cf_game_host(host)) return;
    std::lock_guard<std::mutex> guard(flux_fo_lock);
    if (flux_fo_latched) return;
    if (flux_fo_pending.size() >= 4096) flux_fo_pending.erase(flux_fo_pending.begin());
    flux_fo_pending[request] = url;
}

static void flux_fo_capture(void *request) {
    if (!request) return;
    {
        std::lock_guard<std::mutex> guard(flux_fo_lock);
        auto found = flux_fo_pending.find(request);
        if (found == flux_fo_pending.end()) return;
        flux_fo_pending.erase(found);
    }
    void *response = nullptr;
    if (response_field) api.field_get_value(request, response_field, &response);
    const int status = response ? flux_response_status(response) : 0;
    bool latch_now = false;
    {
        std::lock_guard<std::mutex> guard(flux_fo_lock);
        if (flux_fo_latched) return;
        if (status <= 0 || status >= 500) {
            if (++flux_fo_streak >= 3) {
                flux_fo_latched = true;
                latch_now = true;
            }
        } else if (status < 400) {
            flux_fo_streak = 0;
        }
    }
    if (latch_now) {
        LOGI("fluxrec: [FAILOVER] Cloudflare failing; future requests -> CMO %s "
             "(failed requests not replayed)", flux_fo_cmo_host);
    }
}

static bool flux_fo_rewrite(std::string &url) {
    // Only called once latched. Returns true when url now points at CMO.
    const size_t scheme_end = url.find("://");
    if (scheme_end == std::string::npos) return false;
    const std::string scheme = flux_lower_copy(url.substr(0, scheme_end));
    if (scheme != "http" && scheme != "https") return false;  // wss stays CF
    const size_t auth_start = scheme_end + 3;
    const size_t auth_end = url.find_first_of("/?#", auth_start);
    std::string authority = url.substr(
        auth_start, auth_end == std::string::npos ? std::string::npos : auth_end - auth_start);
    const size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    const size_t colon = authority.find(':');
    const std::string host = flux_lower_copy(
        colon == std::string::npos ? authority : authority.substr(0, colon));
    const std::string rest =
        auth_end == std::string::npos ? "/" : url.substr(auth_end);
    std::string path = rest;
    const size_t cut = path.find_first_of("?#");
    if (cut != std::string::npos) path.resize(cut);
    const bool is_ns = host == "ns.rec.net";
    if (!is_ns && !flux_fo_is_cf_game_host(host)) return false;
    if (flux_lower_copy(path).rfind("/connect/token", 0) == 0) return false;
    url = std::string("https://") + flux_fo_cmo_host + rest;
    return true;
}

static void hook_call_callback(void *request) {
    if (original_call_callback) original_call_callback(request);
    flux_fo_capture(request);
    flux_budget_capture(request);
}""",
    )

    # 2. Rewrite: latched requests go to CMO before the CF downgrade.
    rep(
        """static bool fluxrec_http_rewrite(std::string &url) {
    bool changed = false;
    size_t vp = url.find("v=20260323.01");
    if (vp != std::string::npos) {
        url.replace(vp, 13, "v=20260323.14");
        changed = true;
    }""",
        """static bool fluxrec_http_rewrite(std::string &url) {
    bool changed = false;
    size_t vp = url.find("v=20260323.01");
    if (vp != std::string::npos) {
        url.replace(vp, 13, "v=20260323.14");
        changed = true;
    }
    if (flux_fo_is_latched() && !flux_fo_disabled() && flux_fo_rewrite(url)) {
        return true;
    }""",
    )

    # 3. Track outcomes for every CF game-host request actually sent.
    rep(
        "            flux_budget_remember(request, url);\n",
        "            flux_budget_remember(request, url);\n"
        "            flux_fo_remember(request, url);\n",
    )

    open(p, 'w').write(s)
    print('gotfix203 failover applied')
