p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:80]))
    s = s.replace(old, new, 1)

if 'fluxrec_budget_replay' in s:
    print('gotfix201 budget already applied')
else:
    if '#include <map>' not in s:
        rep('#include <string>\n', '#include <map>\n#include <mutex>\n#include <string>\n')
    budget = r'''
static std::mutex flux_budget_lock;
struct FluxBudgetEntry {
    void *response = nullptr;
    void *klass = nullptr;
    std::string body;
    uint64_t tick_ms = 0;
    int ttl = 0;
};
struct FluxPendingEntry {
    std::string url;
    uint64_t tick_ms = 0;
};
static std::map<std::string, FluxBudgetEntry> flux_budget_cache;
static size_t flux_budget_bytes = 0;
static std::map<void *, FluxPendingEntry> flux_budget_pending;
static long flux_budget_replayed = 0;
static void *response_field = nullptr;
static void *status_field = nullptr;
static void *data_field = nullptr;
static void (*original_call_callback)(void *) = nullptr;

static uint64_t flux_now_ms() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000ULL + static_cast<uint64_t>(ts.tv_nsec) / 1000000ULL;
}

static std::string flux_lower_copy(std::string value) {
    for (char &c : value) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return value;
}

static bool flux_parse_host_path(const std::string &url, std::string &host, std::string &path) {
    const size_t scheme = url.find("://");
    if (scheme == std::string::npos) return false;
    const size_t start = scheme + 3;
    const size_t slash = url.find('/', start);
    std::string authority = url.substr(start, slash == std::string::npos ? std::string::npos : slash - start);
    const size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    const size_t colon = authority.find(':');
    host = flux_lower_copy(colon == std::string::npos ? authority : authority.substr(0, colon));
    if (slash == std::string::npos) {
        path = "/";
        return !host.empty();
    }
    path = url.substr(slash);
    const size_t cut = path.find_first_of("?#");
    if (cut != std::string::npos) path.resize(cut);
    return !host.empty();
}

static int flux_budget_ttl(const std::string &url) {
    std::string host, path;
    if (!flux_parse_host_path(url, host, path)) return 0;
    const std::string lower = flux_lower_copy(path);
    if (lower.size() >= 17 && lower.compare(lower.size() - 17, 17, "/player/heartbeat") == 0) return 120;
    if (lower.rfind("/api/config/", 0) == 0) return 3600;
    if (lower == "/api/gameconfigs/v1/all" || lower == "/api/versioncheck/islandedversions") return 1800;
    if (lower == "/voice/config") return 3600;
    const size_t dot = host.find('.');
    const std::string label = dot == std::string::npos ? host : host.substr(0, dot);
    if ((path == "/" || path.empty()) && label == "ns") return 1800;
    if (label == "img" || label == "cdn") return 7 * 24 * 3600;
    return 0;
}

static void *flux_find_field_named(void *klass, const char *name) {
    if (!klass || !name) return nullptr;
    const std::string backing = std::string("<") + name + ">k__BackingField";
    for (void *current = klass; current; current = api.class_get_parent(current)) {
        void *iter = nullptr;
        while (void *field = api.class_get_fields(current, &iter)) {
            const char *field_name = api.field_get_name(field);
            if (!field_name) continue;
            if (strcmp(field_name, name) == 0 || backing == field_name) return field;
        }
    }
    return nullptr;
}

static int flux_response_status(void *response) {
    int status = -1;
    if (response && status_field) api.field_get_value(response, status_field, &status);
    return status;
}

static bool flux_response_body(void *response, std::string &body) {
    if (!response || !data_field) return false;
    void *data = nullptr;
    api.field_get_value(response, data_field, &data);
    if (!data) return false;
    const uint32_t length = *reinterpret_cast<const uint32_t *>(reinterpret_cast<const uintptr_t>(data) + 0x18);
    if (length == 0 || length > 4u * 1024u * 1024u) return false;
    const char *bytes = reinterpret_cast<const char *>(reinterpret_cast<const uintptr_t>(data) + 0x20);
    body.assign(bytes, length);
    return true;
}

static bool flux_budget_replay(void *request, const std::string &url) {
    if (!request || !response_field || !original_call_callback) return false;
    if (!flux_budget_ttl(url)) return false;
    void *response = nullptr;
    long replayed = 0;
    {
        std::lock_guard<std::mutex> guard(flux_budget_lock);
        auto found = flux_budget_cache.find(url);
        if (found == flux_budget_cache.end()) return false;
        FluxBudgetEntry &entry = found->second;
        const uint64_t now = flux_now_ms();
        if (now - entry.tick_ms >= static_cast<uint64_t>(entry.ttl) * 1000ULL) return false;
        if (!entry.response || !api.object_get_class ||
            api.object_get_class(entry.response) != entry.klass ||
            flux_response_status(entry.response) != 200) {
            flux_budget_bytes -= entry.body.size();
            flux_budget_cache.erase(found);
            return false;
        }
        std::string current;
        if (!flux_response_body(entry.response, current) || current != entry.body) {
            flux_budget_bytes -= entry.body.size();
            flux_budget_cache.erase(found);
            return false;
        }
        response = entry.response;
        replayed = ++flux_budget_replayed;
    }
    api.field_set_value(request, response_field, &response);
    original_call_callback(request);
    if (replayed == 1 || replayed % 100 == 0) {
        LOGI("fluxrec: budget replayed %ld requests", replayed);
    }
    return true;
}

static void flux_budget_remember(void *request, const std::string &url) {
    if (!request) return;
    if (!flux_budget_ttl(url)) return;
    std::lock_guard<std::mutex> guard(flux_budget_lock);
    if (flux_budget_pending.size() >= 4096) {
        auto oldest = flux_budget_pending.begin();
        for (auto it = flux_budget_pending.begin(); it != flux_budget_pending.end(); ++it) {
            if (it->second.tick_ms < oldest->second.tick_ms) oldest = it;
        }
        flux_budget_pending.erase(oldest);
    }
    FluxPendingEntry entry;
    entry.url = url;
    entry.tick_ms = flux_now_ms();
    flux_budget_pending[request] = entry;
}

static void flux_budget_capture(void *request) {
    if (!request) return;
    std::string url;
    {
        std::lock_guard<std::mutex> guard(flux_budget_lock);
        auto found = flux_budget_pending.find(request);
        if (found == flux_budget_pending.end()) return;
        url = found->second.url;
        flux_budget_pending.erase(found);
    }
    const int ttl = flux_budget_ttl(url);
    if (!ttl) return;
    void *response = nullptr;
    if (response_field) api.field_get_value(request, response_field, &response);
    if (!response || flux_response_status(response) != 200) return;
    std::string body;
    if (!flux_response_body(response, body)) return;
    void *klass = api.object_get_class ? api.object_get_class(response) : nullptr;
    if (!klass) return;
    std::lock_guard<std::mutex> guard(flux_budget_lock);
    auto existing = flux_budget_cache.find(url);
    if (existing != flux_budget_cache.end()) {
        flux_budget_bytes -= existing->second.body.size();
        flux_budget_cache.erase(existing);
    }
    while (!flux_budget_cache.empty() &&
           (flux_budget_cache.size() >= 256 || flux_budget_bytes + body.size() > 64u * 1024u * 1024u)) {
        auto oldest = flux_budget_cache.begin();
        for (auto it = flux_budget_cache.begin(); it != flux_budget_cache.end(); ++it) {
            if (it->second.tick_ms < oldest->second.tick_ms) oldest = it;
        }
        flux_budget_bytes -= oldest->second.body.size();
        flux_budget_cache.erase(oldest);
    }
    FluxBudgetEntry entry;
    entry.response = response;
    entry.klass = klass;
    entry.body = std::move(body);
    entry.tick_ms = flux_now_ms();
    entry.ttl = ttl;
    flux_budget_bytes += entry.body.size();
    flux_budget_cache.emplace(url, std::move(entry));
}

static void hook_call_callback(void *request) {
    if (original_call_callback) original_call_callback(request);
    flux_budget_capture(request);
}
'''
    anchor = 'static bool fluxrec_path_exists(const char *path) { return access(path, F_OK) == 0; }'
    if anchor not in s:
        raise SystemExit('missing budget anchor')
    s = s.replace(anchor, budget + '\n' + anchor, 1)

    old_hook_tail = r'''                }
            }
        }
    }
    void *result = original_http_send(request, method);'''
    new_hook_tail = r'''                }
            }
            if (fluxrec_budget_replay(request, url)) {
                LOGI("fluxrec: budget replay url=[%s]", url.c_str());
                return request;
            }
            fluxrec_budget_remember(request, url);
        }
    }
    void *result = original_http_send(request, method);'''
    rep(old_hook_tail, new_hook_tail)

    start = s.find('bool install_hooks() {')
    end = s.find('\nvoid *bootstrap(void *) {', start)
    if start < 0 or end < 0:
        raise SystemExit('missing install_hooks anchor')
    new_install = r'''bool install_hooks() {
    auto classes = all_classes();
    if (classes.empty()) return false;

    void *http_manager = find_class(classes, "HTTPManager", "BestHTTP");
    const void *send = find_method(http_manager, "SendRequest", 1);
    void *request_class = nullptr;
    void *response_class = nullptr;
    if (send) {
        request_class = find_class(classes, "HTTPRequest", "BestHTTP");
        uri_field = find_field(request_class, nullptr, "System.Uri");
        uri_class = find_class(classes, "Uri", "System");
        uri_to_string = find_method(uri_class, "ToString", 0);
        uri_ctor = find_method(uri_class, ".ctor", 1);
        response_field = flux_find_field_named(request_class, "Response");
        response_class = find_class(classes, "HTTPResponse", "BestHTTP");
        status_field = flux_find_field_named(response_class, "StatusCode");
        data_field = flux_find_field_named(response_class, "Data");
    }
    const void *photon = find_photon_factory(classes);
    LOGI("fluxrec: scan classes=%zu manager=%p send=%p urifield=%p uriclass=%p tostr=%p ctor=%p photon=%p resfield=%p statusfield=%p datafield=%p",
         classes.size(), http_manager, send, uri_field, uri_class, uri_to_string, uri_ctor, photon,
         response_field, status_field, data_field);
    if (!send || !uri_field || !uri_class || !uri_to_string || !uri_ctor) return false;
    bool http_ok = hook_method(send, reinterpret_cast<void *>(hook_http_send),
                               reinterpret_cast<void **>(&original_http_send), "BestHTTP.HTTPManager.SendRequest");
    bool photon_ok = true;
    if (photon) {
        photon_ok = hook_method(photon, reinterpret_cast<void *>(hook_photon_factory),
                                reinterpret_cast<void **>(&original_photon_factory), "Photon AppSettings factory");
    } else {
        LOGI("fluxrec: no Photon AppSettings factory; photon hook skipped");
    }
    bool budget_ok = true;
    if (request_class) {
        const void *call_cb = find_method(request_class, "CallCallback", 0);
        if (call_cb) {
            budget_ok = hook_method(call_cb, reinterpret_cast<void *>(hook_call_callback),
                                    reinterpret_cast<void **>(&original_call_callback),
                                    "BestHTTP.HTTPRequest.CallCallback");
        } else {
            LOGI("fluxrec: no CallCallback; budget capture disabled");
        }
    }
    if (!response_field || !status_field || !data_field) {
        LOGI("fluxrec: budget fields incomplete; replay disabled");
    }
    return http_ok && photon_ok && budget_ok;
}'''
    s = s[:start] + new_install + s[end:]
    open(p, 'w').write(s)
    print('gotfix201 request-budget patch applied')
