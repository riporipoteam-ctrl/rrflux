p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

inc = '#include <time.h>'
add = '#include <time.h>' + chr(10) + '#include <fcntl.h>' + chr(10) + '#include <signal.h>' + chr(10) + '#include <ucontext.h>'
if '#include <signal.h>' not in s:
    s = s.replace(inc, add, 1)

handler = r'''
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
        if (v >= 0x7000000000ULL && v < 0x800000000000ULL) {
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
if i < 0: raise SystemExit('anchor missing')
s = s[:i] + handler + chr(10) + s[i:]
old = 'LOGI("Flux Rec mobile hooks active");'
if old not in s: raise SystemExit('active log missing')
s = s.replace(old, 'fluxrec_install_crash_handler();' + chr(10) + '            ' + old, 1)
open(p, 'w').write(s)
print('patched gotfix95')
