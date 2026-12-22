p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

def replace_between(start_marker, end_marker, new_text):
    global s
    a = s.find(start_marker)
    if a < 0:
        raise SystemExit('start missing ' + start_marker[:40])
    b = s.find(end_marker, a + len(start_marker))
    if b < 0:
        raise SystemExit('end missing ' + end_marker[:40])
    s = s[:a] + new_text + s[b:]

def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:80]))
    s = s.replace(old, new, 1)

rep('using HttpSend = void *(*)(void *);', 'using HttpSend = void *(*)(void *, void *);')

diag = r'''        {
            typedef size_t (*FluxFieldOff)(void *);
            FluxFieldOff foff = reinterpret_cast<FluxFieldOff>(dlsym(il2cpp_handle, "il2cpp_field_get_offset"));
            void *fiter = nullptr;
            int fidx = 0;
            while (void *fld = api.class_get_fields(request_class, &fiter)) {
                const char *fn = api.field_get_name(fld);
                std::string ft = type_name(api.field_get_type(fld));
                LOGI("fluxrec: req field %d %s type=%s off=%lld", fidx++, fn ? fn : "?", ft.c_str(), foff ? (long long)foff(fld) : -1LL);
            }
            if (foff) LOGI("fluxrec: uri_field offset=%lld", (long long)foff(uri_field));
            req_state_field = find_field(request_class, "<State>k__BackingField", nullptr);
            req_response_field = find_field(request_class, "<Response>k__BackingField", nullptr);
            req_exception_field = find_field(request_class, "<Exception>k__BackingField", nullptr);
            req_altssl_field = find_field(request_class, "<UseAlternateSSL>k__BackingField", nullptr);
            LOGI("fluxrec: watch fields state=%p resp=%p exc=%p altssl=%p", req_state_field, req_response_field, req_exception_field, req_altssl_field);
        }
'''
rep('        uri_field = find_field(request_class, nullptr, "System.Uri");',
    '        uri_field = find_field(request_class, nullptr, "System.Uri");\n' + diag)

rep('    const void *photon = find_photon_factory(classes);',
    '    bool http_ok_early = false;\n    if (send) {\n        http_ok_early = hook_method(send, reinterpret_cast<void *>(hook_http_send),\n                                    reinterpret_cast<void **>(&original_http_send), "BestHTTP.HTTPManager.SendRequest");\n    }\n    const void *photon = find_photon_factory(classes);')
rep('    bool http_ok = hook_method(send, reinterpret_cast<void *>(hook_http_send),\n                               reinterpret_cast<void **>(&original_http_send), "BestHTTP.HTTPManager.SendRequest");',
    '    bool http_ok = http_ok_early;')

new_hook = r'''static bool fluxrec_path_exists(const char *path) { return access(path, F_OK) == 0; }
static void *fluxrec_hold_uri = nullptr;
static void *fluxrec_pending_exc = nullptr;
void *req_state_field = nullptr;
void *req_response_field = nullptr;
void *req_exception_field = nullptr;
void *req_altssl_field = nullptr;

static std::string fluxrec_read_string_loose(void *value) {
    if (!value) return {};
    const auto *raw = static_cast<const uint8_t *>(value);
    int32_t length = *reinterpret_cast<const int32_t *>(raw + 0x10);
    if (length <= 0) return {};
    if (length > 700) length = 700;
    const auto *chars = reinterpret_cast<const uint16_t *>(raw + 0x14);
    std::string out;
    out.reserve(static_cast<size_t>(length));
    for (int32_t i = 0; i < length; ++i) {
        uint16_t c = chars[i];
        if (c == '\n' || c == '\r' || c == '\t') c = ' ';
        if (c < 0x20 || c > 0x7e) c = '?';
        out.push_back(static_cast<char>(c));
    }
    return out;
}

typedef const void *(*FluxClassGetType)(void *);

static void fluxrec_log_exception(void *exc) {
    if (!exc) return;
    FluxClassGetType cgt = reinterpret_cast<FluxClassGetType>(dlsym(il2cpp_handle, "il2cpp_class_get_type"));
    void *ek = api.object_get_class(exc);
    for (int depth = 0; ek && depth < 8; ++depth) {
        const char *en = api.class_get_name(ek);
        const char *ens = api.class_get_namespace(ek);
        std::string tname = cgt ? type_name(cgt(ek)) : std::string();
        LOGI("fluxrec: watch exc cls[%d]=%s.%s type=[%s]", depth, ens ? ens : "", en ? en : "?", tname.c_str());
        void *fiter = nullptr;
        while (void *fld = api.class_get_fields(ek, &fiter)) {
            const char *fn = api.field_get_name(fld);
            std::string ft = type_name(api.field_get_type(fld));
            if (ft.find("String") != std::string::npos) {
                void *sv = nullptr;
                api.field_get_value(exc, fld, &sv);
                std::string sval = fluxrec_read_string_loose(sv);
                if (!sval.empty()) LOGI("fluxrec: watch exc %s.%s=[%s]", en ? en : "?", fn ? fn : "?", sval.c_str());
            } else if (ft.find("Byte") != std::string::npos) {
                unsigned char bv = 0;
                api.field_get_value(exc, fld, &bv);
                LOGI("fluxrec: watch exc %s.%s byte=%u", en ? en : "?", fn ? fn : "?", (unsigned)bv);
            } else if (ft.find("Int32") != std::string::npos) {
                int32_t iv = 0;
                api.field_get_value(exc, fld, &iv);
                LOGI("fluxrec: watch exc %s.%s int=%d", en ? en : "?", fn ? fn : "?", (int)iv);
            }
        }
        if (!api.class_get_parent) break;
        ek = api.class_get_parent(ek);
    }
}

static void fluxrec_log_exc_methods(void *exc) {
    if (!exc) return;
    void *ek = api.object_get_class(exc);
    for (int depth = 0; ek && depth < 8; ++depth) {
        void *miter = nullptr;
        while (const void *m = api.class_get_methods(ek, &miter)) {
            const char *mn = api.method_get_name(m);
            if (!mn || api.method_get_param_count(m) != 0) continue;
            if (strcmp(mn, "get_Message") == 0 || strcmp(mn, "ToString") == 0 || strcmp(mn, "get_StackTrace") == 0) {
                void *ex2 = nullptr;
                void *s2 = api.runtime_invoke(m, exc, nullptr, &ex2);
                std::string msg = ex2 ? std::string("<invoke-exc>") : fluxrec_read_string_loose(s2);
                LOGI("fluxrec: watch exc invoke %s=[%s] ex2=%p", mn, msg.c_str(), ex2);
            }
        }
        if (!api.class_get_parent) break;
        ek = api.class_get_parent(ek);
    }
}

struct FluxWatch { void *req; };
static void *fluxrec_watch_thread(void *a) {
    FluxWatch *w = reinterpret_cast<FluxWatch *>(a);
    void *req = w->req;
    delete w;
    int last = -99;
    for (int i = 0; i < 160; ++i) {
        long long v = 0;
        if (req_state_field) api.field_get_value(req, req_state_field, &v);
        int st = static_cast<int>(v);
        if (st != last) { LOGI("fluxrec: watch req=%p state=%d i=%d", req, st, i); last = st; }
        if (st >= 3) break;
        usleep(50000);
    }
    void *exc = nullptr;
    if (req_exception_field) api.field_get_value(req, req_exception_field, &exc);
    void *resp = nullptr;
    if (req_response_field) api.field_get_value(req, req_response_field, &resp);
    int code = -1;
    if (resp) {
        void *rk = api.object_get_class(resp);
        void *scf = find_field(rk, "StatusCode", nullptr);
        if (scf) { long long c = -1; api.field_get_value(resp, scf, &c); code = static_cast<int>(c); }
    }
    LOGI("fluxrec: watch done req=%p state=%d resp=%p status=%d exc=%p", req, last, resp, code, exc);
    if (exc) { fluxrec_log_exception(exc); fluxrec_pending_exc = exc; }
    return nullptr;
}

void *hook_http_send(void *request, void *method) {
    bool redirected = false;
    if (fluxrec_pending_exc) {
        void *pe = fluxrec_pending_exc;
        fluxrec_pending_exc = nullptr;
        LOGI("fluxrec: pending exc=%p now log methods on caller thread", pe);
        fluxrec_log_exc_methods(pe);
    }
    if (request) {
        void *rk = api.object_get_class(request);
        const char *rn = rk ? api.class_get_name(rk) : nullptr;
        LOGI("fluxrec: http request req=%p cls=%s uri_field=%p", request, rn ? rn : "?", uri_field);
    }
    if (request && uri_field && uri_to_string && uri_ctor && uri_class) {
        void *uri = nullptr;
        api.field_get_value(request, uri_field, &uri);
        if (uri) {
            void *exception = nullptr;
            void *text = api.runtime_invoke(uri_to_string, uri, nullptr, &exception);
            std::string url = exception ? std::string() : read_ascii_uri(text);
            LOGI("fluxrec: http request url=[%s] uri=%p", url.c_str(), uri);
            if (use_configured_name_server(url)) {
                if (fluxrec_path_exists("/data/data/com.AgainstGravity.RecRoom/files/fluxrec_noredirect")) {
                    LOGI("fluxrec: noredirect marker present, leaving url");
                } else {
                    void *new_uri = api.object_new(uri_class);
                    void *new_text = api.string_new(url.c_str());
                    if (!new_uri || !new_text) {
                        LOGE("failed to allocate redirected System.Uri");
                        return original_http_send(request, method);
                    }
                    void *args[] = {new_text};
                    exception = nullptr;
                    void *inv = api.runtime_invoke(uri_ctor, new_uri, args, &exception);
                    LOGI("fluxrec: uri ctor new=%p ret=%p exc=%p", new_uri, inv, exception);
                    if (!exception) {
                        fluxrec_hold_uri = new_uri;
                        exception = nullptr;
                        void *newstr = api.runtime_invoke(uri_to_string, new_uri, nullptr, &exception);
                        std::string check = exception ? std::string("<exc>") : read_ascii_uri(newstr);
                        LOGI("fluxrec: new uri tostring=[%s] exc=%p", check.c_str(), exception);
                        api.field_set_value(request, uri_field, new_uri);
                        void *back = nullptr;
                        api.field_get_value(request, uri_field, &back);
                        LOGI("redirected name server to %s newuri=%p field_back=%p match=%d", FLUXREC_SERVER_HOST, new_uri, back, back == new_uri ? 1 : 0);
                        if (req_altssl_field) {
                            unsigned char before = 0;
                            api.field_get_value(request, req_altssl_field, &before);
                            unsigned char disabled = 0;
                            api.field_set_value(request, req_altssl_field, &disabled);
                            unsigned char after = 1;
                            api.field_get_value(request, req_altssl_field, &after);
                            LOGI("fluxrec: UseAlternateSSL before=%u after=%u", (unsigned)before, (unsigned)after);
                        }
                        redirected = true;
                    } else {
                        LOGE("failed to construct redirected System.Uri");
                    }
                }
            }
        }
    }
    void *result = original_http_send(request, method);
    LOGI("fluxrec: original_http_send returned %p", result);
    if (redirected && request) {
        FluxWatch *w = new FluxWatch();
        w->req = request;
        pthread_t th;
        if (pthread_create(&th, nullptr, fluxrec_watch_thread, w) == 0) pthread_detach(th); else delete w;
    }
    return result;
}
'''
replace_between('static bool fluxrec_path_exists(const char *path)', 'using PhotonFactory', new_hook)

open(p, 'w').write(s)
print('patched gotfix100 disable BC alt ssl on redirected request')
