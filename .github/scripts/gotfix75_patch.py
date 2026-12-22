p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:60]))
    s = s.replace(old, new, 1)

rep('#include <android/log.h>\n#include <sys/mman.h>',
    '#include <android/log.h>\n#include <errno.h>\n#include <stdio.h>\n#include <sys/mman.h>\n#include <time.h>')

rep('static bool fluxrec_install_inline_hook(void *target, void *replacement, void **original) {',
'''static bool fluxrec_addr_executable(void *addr) {
    FILE *f = fopen("/proc/self/maps", "r");
    if (!f) return false;
    char line[512];
    char perms[8];
    unsigned long long start = 0, end = 0;
    unsigned long long target = reinterpret_cast<unsigned long long>(addr);
    bool ok = false;
    while (fgets(line, sizeof(line), f)) {
        if (sscanf(line, "%llx-%llx %7s", &start, &end, perms) != 3) continue;
        if (target >= start && target < end) {
            ok = perms[2] == 'x';
            break;
        }
    }
    fclose(f);
    return ok;
}

static bool fluxrec_install_inline_hook(void *target, void *replacement, void **original) {''')

rep('''    void *address = *reinterpret_cast<void *const *>(method);
    if (!address) {
        LOGE("method has no code pointer: %s", label);
        return false;
    }
#if defined(__ANDROID__)
    if (!fluxrec_install_inline_hook(address, replacement, original)) {
        LOGE("hook failed for %s at %p", label, address);
        return false;
    }
#else
    install_code_hook(address, replacement, original);
#endif''',
'''    void *address = nullptr;
#if defined(__ANDROID__)
    static int hook_fail_logs = 0;
    const uint64_t *raw = reinterpret_cast<const uint64_t *>(method);
    int chosen = -1;
    for (int i = 0; i < 8; ++i) {
        void *candidate = reinterpret_cast<void *>(raw[i]);
        if (!candidate) continue;
        Dl_info di{};
        bool in_mod = dladdr(candidate, &di) && di.dli_fbase != nullptr;
        bool exec = in_mod && fluxrec_addr_executable(candidate);
        LOGI("fluxrec: field %d %p module=%s exec=%d", i, candidate,
             in_mod ? (di.dli_fname ? di.dli_fname : "?") : "-", exec ? 1 : 0);
        if (chosen < 0 && exec && (raw[i] & 3) == 0 &&
            strstr(di.dli_fname ? di.dli_fname : "", "libil2cpp")) chosen = i;
    }
    if (chosen < 0) {
        if (hook_fail_logs < 2) LOGE("method has no executable field: %s (first=%p)", label, reinterpret_cast<void *>(raw[0]));
        ++hook_fail_logs;
        return false;
    }
    address = reinterpret_cast<void *>(raw[chosen]);
    LOGI("hook: using field %d of %s -> %p", chosen, label, address);
    if (!fluxrec_install_inline_hook(address, replacement, original)) {
        LOGE("hook failed for %s at %p", label, address);
        ++hook_fail_logs;
        return false;
    }
#else
    address = *reinterpret_cast<void *const *>(method);
    if (!address) {
        LOGE("method has no code pointer: %s", label);
        return false;
    }
    install_code_hook(address, replacement, original);
#endif''')

rep('''void *bootstrap(void *) {
    bool attached = false;''', '''void *bootstrap(void *) {
    bool attached = false;
    bool pause_done = false;''')

rep('''        if (attached && install_hooks()) {''', '''        if (attached && !pause_done) {
            pause_done = true;
            LOGI("fluxrec: post-attach settle wait");
            struct timespec req{5, 0};
            struct timespec rem{0, 0};
            while (nanosleep(&req, &rem) == -1 && errno == EINTR) req = rem;
            continue;
        }
        if (attached && install_hooks()) {''')

open(p, 'w').write(s)
print('patched gotfix75')
