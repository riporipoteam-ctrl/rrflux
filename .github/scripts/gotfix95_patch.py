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

if '#include <signal.h>' not in s:
    rep('#include <time.h>', '#include <time.h>\n#include <fcntl.h>\n#include <signal.h>\n#include <ucontext.h>')

crash_handler = r'''
static int fluxrec_crash_fd = -1;
static void fluxrec_crash_chr(char c) { if (fluxrec_crash_fd >= 0) { ssize_t r = write(fluxrec_crash_fd, &c, 1); (void)r; } }
static void fluxrec_crash_str(const char *t) { if (fluxrec_crash_fd >= 0) { ssize_t r = write(fluxrec_crash_fd, t, strlen(t)); (void)r; } }
static void fluxrec_crash_kv(const char *k, unsigned long long v) {
    char b[96];
    int n = snprintf(b, sizeof(b), "%s%llx", k, v);
    if (n > 0) fluxrec_crash_str(b);
    fluxrec_crash_chr(10);
}
static void fluxrec_crash_handler(int sig, siginfo_t *si, void *uctx) {
    static volatile sig_atomic_t in_handler = 0;
    if (in_handler) _exit(139);
    in_handler = 1;
    fluxrec_crash_fd = open("/data/data/com.AgainstGravity.RecRoom/files/fluxrec-crash.txt", O_WRONLY | O_CREAT | O_APPEND, 0666);
    if (fluxrec_crash_fd < 0) fluxrec_crash_fd = open("/storage/emulated/0/Android/data/com.AgainstGravity.RecRoom/files/fluxrec-crash.txt", O_WRONLY | O_CREAT | O_APPEND, 0666);
    ucontext_t *uc = reinterpret_cast<ucontext_t *>(uctx);
    fluxrec_crash_str("=== FLUXREC CRASH ==="); fluxrec_crash_chr(10);
    fluxrec_crash_kv("sig=", static_cast<unsigned long long>(sig));
    fluxrec_crash_kv("tid=", static_cast<unsigned long long>(0));
    fluxrec_crash_kv("si_code=", static_cast<unsigned long long>(si ? si->si_code : 0));
    fluxrec_crash_kv("si_addr=", static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(si ? si->si_addr : nullptr)));
    fluxrec_crash_kv("pc=", static_cast<unsigned long long>(uc->uc_mcontext.pc));
    fluxrec_crash_kv("lr=", static_cast<unsigned long long>(uc->uc_mcontext.regs[30]));
    fluxrec_crash_kv("sp=", static_cast<unsigned long long>(uc->uc_mcontext.sp));
    fluxrec_crash_kv("fp=", static_cast<unsigned long long>(uc->uc_mcontext.regs[29]));
    for (int i = 0; i <= 30; ++i) {
        char k[16];
        snprintf(k, sizeof(k), "x%d=", i);
        fluxrec_crash_kv(k, static_cast<unsigned long long>(uc->uc_mcontext.regs[i]));
    }
    FILE *f = fopen("/proc/self/maps", "r");
    if (f) {
        char line[512];
        fluxrec_crash_str("--- maps ---"); fluxrec_crash_chr(10);
        while (fgets(line, sizeof(line), f)) {
            if (strstr(line, "libil2cpp") || strstr(line, "libunity") || strstr(line, "libfluxrec") || strstr(line, "libmain.so") || strstr(line, "libpairip") || strstr(line, "libc.so")) fluxrec_crash_str(line);
        }
        fclose(f);
    }
    fluxrec_crash_str("--- fp chain ---"); fluxrec_crash_chr(10);
    unsigned long long fp = static_cast<unsigned long long>(uc->uc_mcontext.regs[29]);
    for (int i = 0; i < 24 && fp > 0x1000 && (fp & 7) == 0; ++i) {
        unsigned long long *pp = reinterpret_cast<unsigned long long *>(static_cast<uintptr_t>(fp));
        unsigned long long prev = pp[0], ret = pp[1];
        fluxrec_crash_kv("frame ", ret);
        if (ret == 0 || prev <= fp || prev - fp > 0x100000) break;
        fp = prev;
    }
    fluxrec_crash_str("--- stack words ---"); fluxrec_crash_chr(10);
    unsigned long long sp = static_cast<unsigned long long>(uc->uc_mcontext.sp) & ~7ULL;
    for (int i = 0; i < 512; ++i) {
        unsigned long long v = *reinterpret_cast<unsigned long long *>(static_cast<uintptr_t>(sp + i * 8));
        if (v >= 0x7000000000ULL && v < 0x1000000000000ULL) {
            fluxrec_crash_kv("stk ", v);
        }
    }
    fluxrec_crash_str("=== END FLUXREC CRASH ==="); fluxrec_crash_chr(10);
    if (fluxrec_crash_fd >= 0) close(fluxrec_crash_fd);
    signal(sig, SIG_DFL);
    raise(sig);
    _exit(139);
}
static void fluxrec_install_crash_handler() {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = fluxrec_crash_handler;
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGSEGV, &sa, nullptr);
    sigaction(SIGBUS, &sa, nullptr);
    sigaction(SIGILL, &sa, nullptr);
    sigaction(SIGABRT, &sa, nullptr);
}
'''
anchor = 'bool install_hooks() {'
i = s.find(anchor)
if i < 0:
    raise SystemExit('anchor missing')
s = s[:i] + crash_handler + '\n' + s[i:]

method_map = r'''
#if defined(__ANDROID__)
struct FluxExecRange { uintptr_t lo; uintptr_t hi; };

static std::vector<FluxExecRange> fluxrec_exec_ranges() {
    std::vector<FluxExecRange> out;
    FILE *f = fopen("/proc/self/maps", "r");
    if (!f) return out;
    char line[512];
    while (fgets(line, sizeof(line), f)) {
        unsigned long long lo = 0, hi = 0;
        char perms[8] = {0};
        if (sscanf(line, "%llx-%llx %7s", &lo, &hi, perms) != 3) continue;
        if (perms[2] == 'x' && strstr(line, "libil2cpp")) {
            FluxExecRange r;
            r.lo = static_cast<uintptr_t>(lo);
            r.hi = static_cast<uintptr_t>(hi);
            out.push_back(r);
        }
    }
    fclose(f);
    return out;
}

static bool fluxrec_in_ranges(uintptr_t a, const std::vector<FluxExecRange> &rs) {
    for (size_t i = 0; i < rs.size(); ++i) {
        if (a >= rs[i].lo && a < rs[i].hi) return true;
    }
    return false;
}

static void *fluxrec_method_code_ptr(const void *method, const std::vector<FluxExecRange> &rs) {
    const uint64_t *raw = reinterpret_cast<const uint64_t *>(method);
    for (int i = 0; i < 8; ++i) {
        uint64_t v = raw[i];
        if (!v) continue;
        if ((v & 3) != 0) continue;
        if (fluxrec_in_ranges(static_cast<uintptr_t>(v), rs)) return reinterpret_cast<void *>(static_cast<uintptr_t>(v));
    }
    return nullptr;
}

struct FluxMethodEntry { uintptr_t addr; std::string label; };

static void fluxrec_dump_method_map() {
    auto classes = all_classes();
    auto ranges = fluxrec_exec_ranges();
    LOGI("fluxrec: method map start classes=%zu ranges=%zu", classes.size(), ranges.size());
    std::vector<FluxMethodEntry> entries;
    entries.reserve(262144);
    for (size_t ci = 0; ci < classes.size(); ++ci) {
        void *klass = classes[ci];
        const char *cn = api.class_get_name(klass);
        const char *ns = api.class_get_namespace(klass);
        std::string cname;
        if (ns && ns[0]) { cname = std::string(ns) + "." + (cn ? cn : "?"); }
        else { cname = cn ? cn : "?"; }
        void *iter = nullptr;
        while (const void *method = api.class_get_methods(klass, &iter)) {
            void *code = fluxrec_method_code_ptr(method, ranges);
            if (!code) continue;
            const char *mn = api.method_get_name(method);
            uint32_t pc = api.method_get_param_count(method);
            char lbl[256];
            snprintf(lbl, sizeof(lbl), "%s::%s(%u)", cname.c_str(), mn ? mn : "?", pc);
            FluxMethodEntry e;
            e.addr = reinterpret_cast<uintptr_t>(code);
            e.label = lbl;
            entries.push_back(e);
        }
    }
    std::sort(entries.begin(), entries.end(), [](const FluxMethodEntry &a, const FluxMethodEntry &b) { return a.addr < b.addr; });
    LOGI("fluxrec: method map classes=%zu entries=%zu", classes.size(), entries.size());
    Dl_info info{};
    uintptr_t base = 0;
    if (dladdr(reinterpret_cast<void *>(api.domain_get), &info) && info.dli_fbase) base = reinterpret_cast<uintptr_t>(info.dli_fbase);
    const uintptr_t targets[] = {0x18e05890ull, 0x1752ee48ull, 0x1752da58ull, 0x1752eea0ull, 0x17aca7e0ull};
    for (size_t ti = 0; ti < sizeof(targets) / sizeof(targets[0]); ++ti) {
        uintptr_t off = targets[ti];
        uintptr_t a = base + off;
        auto it = std::upper_bound(entries.begin(), entries.end(), a, [](uintptr_t v, const FluxMethodEntry &e) { return v < e.addr; });
        if (it != entries.begin()) {
            --it;
            LOGI("fluxrec: target base+0x%llx -> %s at +0x%llx delta=0x%llx",
                 static_cast<unsigned long long>(off), it->label.c_str(),
                 static_cast<unsigned long long>(it->addr - base),
                 static_cast<unsigned long long>(a - it->addr));
        } else {
            LOGI("fluxrec: target base+0x%llx no method", static_cast<unsigned long long>(off));
        }
    }
}
#endif
'''
i = s.find('bool install_hooks() {')
if i < 0:
    raise SystemExit('install anchor missing')
s = s[:i] + method_map + '\n' + s[i:]

rep('LOGI("Flux Rec mobile hooks active");',
    'fluxrec_install_crash_handler();\n            fluxrec_dump_method_map();\n            LOGI("Flux Rec mobile hooks active");')

new_hook = r'''static bool fluxrec_path_exists(const char *path) { return access(path, F_OK) == 0; }

void *hook_http_send(void *request) {
    if (request && uri_field && uri_to_string && uri_ctor && uri_class) {
        void *uri = nullptr;
        api.field_get_value(request, uri_field, &uri);
        if (uri) {
            void *exception = nullptr;
            void *text = api.runtime_invoke(uri_to_string, uri, nullptr, &exception);
            std::string url = exception ? std::string() : read_ascii_uri(text);
            LOGI("fluxrec: http request url=[%s]", url.c_str());
            if (use_configured_name_server(url)) {
                if (fluxrec_path_exists("/data/data/com.AgainstGravity.RecRoom/files/fluxrec_noredirect")) {
                    LOGI("fluxrec: noredirect marker present, leaving url");
                } else {
                    void *new_uri = api.object_new(uri_class);
                    void *new_text = api.string_new(url.c_str());
                    if (!new_uri || !new_text) {
                        LOGE("failed to allocate redirected System.Uri");
                        return original_http_send(request);
                    }
                    void *args[] = {new_text};
                    exception = nullptr;
                    api.runtime_invoke(uri_ctor, new_uri, args, &exception);
                    if (!exception) {
                        api.field_set_value(request, uri_field, &new_uri);
                        LOGI("redirected name server to %s newuri=%p", FLUXREC_SERVER_HOST, new_uri);
                    } else {
                        LOGE("failed to construct redirected System.Uri");
                    }
                }
            }
        }
    }
    void *result = original_http_send(request);
    LOGI("fluxrec: original_http_send returned %p", result);
    return result;
}
'''
replace_between('void *hook_http_send(void *request) {', 'using PhotonFactory', new_hook)

open(p, 'w').write(s)
print('patched gotfix95 v4 (crash handler first, fast method map, url log)')
