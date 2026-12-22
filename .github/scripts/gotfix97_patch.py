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

new_hook = r'''static bool fluxrec_path_exists(const char *path) { return access(path, F_OK) == 0; }
static void *fluxrec_hold_uri = nullptr;

static bool fluxrec_http_rewrite(std::string &url) {
    bool changed = false;
    size_t vp = url.find("v=20260323.01");
    if (vp != std::string::npos) {
        url.replace(vp, 13, "v=20260323.14");
        changed = true;
    }
    if (use_configured_name_server(url)) {
        if (url.compare(0, 8, "https://") == 0) url.replace(0, 8, "http://");
        return true;
    }
    if (url.compare(0, 8, "https://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        url.replace(0, 8, "http://");
        return true;
    }
    return changed;
}

void *hook_http_send(void *request, void *method) {
    if (request && uri_field && uri_to_string && uri_ctor && uri_class) {
        void *uri = nullptr;
        api.field_get_value(request, uri_field, &uri);
        if (uri) {
            void *exception = nullptr;
            void *text = api.runtime_invoke(uri_to_string, uri, nullptr, &exception);
            std::string url = exception ? std::string() : read_ascii_uri(text);
            LOGI("fluxrec: http request url=[%s]", url.c_str());
            if (fluxrec_http_rewrite(url)) {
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
                    if (!exception) {
                        fluxrec_hold_uri = new_uri;
                        api.field_set_value(request, uri_field, new_uri);
                        void *back = nullptr;
                        api.field_get_value(request, uri_field, &back);
                        LOGI("fluxrec: redirected to [%s] newuri=%p inv=%p back=%p match=%d", url.c_str(), new_uri, inv, back, back == new_uri ? 1 : 0);
                    } else {
                        LOGE("failed to construct redirected System.Uri");
                    }
                }
            }
        }
    }
    void *result = original_http_send(request, method);
    LOGI("fluxrec: original_http_send returned %p", result);
    return result;
}
'''
replace_between('static bool fluxrec_path_exists(const char *path)', 'using PhotonFactory', new_hook)

open(p, 'w').write(s)
print('patched gotfix102 http redirect + version v=20260323.14')
