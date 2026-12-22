p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:60]))
    s = s.replace(old, new, 1)

rep('''#if defined(__ANDROID__)
    if (!fluxrec_install_inline_hook(address, replacement, original)) {
        LOGE("hook failed for %s at %p", label, address);
        return false;
    }
#else''', '''#if defined(__ANDROID__)
    const uint64_t *raw = reinterpret_cast<const uint64_t *>(method);
    LOGI("fluxrec: struct %s @%p: %016llx %016llx %016llx %016llx %016llx %016llx %016llx %016llx",
         label, method, (unsigned long long)raw[0], (unsigned long long)raw[1],
         (unsigned long long)raw[2], (unsigned long long)raw[3], (unsigned long long)raw[4],
         (unsigned long long)raw[5], (unsigned long long)raw[6], (unsigned long long)raw[7]);
    static int hook_fail_logs = 0;
    if (!fluxrec_install_inline_hook(address, replacement, original)) {
        if (hook_fail_logs < 2) LOGE("hook failed for %s at %p", label, address);
        ++hook_fail_logs;
        return false;
    }
#else''')

rep('''    LOGI("fluxrec: scan classes=%zu manager=%p send=%p urifield=%p uriclass=%p tostr=%p ctor=%p photon=%p",
         classes.size(), http_manager, send, uri_field, uri_class, uri_to_string, uri_ctor, photon);''', '''    static bool scan_logged = false;
    if (!scan_logged) {
        LOGI("fluxrec: scan classes=%zu manager=%p send=%p urifield=%p uriclass=%p tostr=%p ctor=%p photon=%p",
             classes.size(), http_manager, send, uri_field, uri_class, uri_to_string, uri_ctor, photon);
        scan_logged = true;
    }''')

rep('''    return nullptr;
}

bool install_hooks() {''', '''    static bool labels_logged = false;
    if (!labels_logged) {
        labels_logged = true;
        for (void *klass : classes) {
            const char *n = api.class_get_name(klass);
            const char *ns = api.class_get_namespace(klass);
            if (n && strcmp(n, "AppSettings") == 0) {
                LOGI("fluxrec: class %s.%s", ns ? ns : "", n);
                void *it = nullptr;
                while (const void *m = api.class_get_methods(klass, &it)) {
                    uint32_t impl = 0;
                    uint32_t fl = api.method_get_flags(m, &impl);
                    LOGI("fluxrec: AppSettings method %s params=%u flags=%x ret=%s",
                         api.method_get_name(m), api.method_get_param_count(m), fl,
                         type_name(api.method_get_return_type(m)).c_str());
                }
            }
        }
    }
    return nullptr;
}

bool install_hooks() {''')

open(p, 'w').write(s)
print('patched diagnostics')
