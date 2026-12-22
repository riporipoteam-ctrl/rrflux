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

new_map = r'''static void *fluxrec_map_near(void *target, size_t size) {
    const uint64_t t = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(target));
    const uint64_t reach = 0x60000000ULL;
    const uint64_t lo = t > reach ? (t - reach) : 0x100000ULL;
    const uint64_t hi = t + reach;
    for (int round = 0; round < 64; ++round) {
        uint64_t best = 0;
        uint64_t best_dist = ~static_cast<uint64_t>(0);
        FILE *f = fopen("/proc/self/maps", "r");
        if (!f) {
            LOGE("hook: cannot open /proc/self/maps errno=%d", errno);
            return nullptr;
        }
        char line[512];
        uint64_t prev_end = 0;
        while (fgets(line, sizeof(line), f)) {
            unsigned long long start = 0, end = 0;
            if (sscanf(line, "%llx-%llx", &start, &end) != 2) continue;
            uint64_t gap_lo = prev_end > lo ? prev_end : lo;
            uint64_t gap_hi = static_cast<uint64_t>(start) < hi ? static_cast<uint64_t>(start) : hi;
            if (gap_hi > gap_lo && gap_hi - gap_lo >= size) {
                uint64_t candidate = (gap_lo + 0xfffULL) & ~0xfffULL;
                if (candidate + size <= gap_hi) {
                    uint64_t dist = candidate > t ? candidate - t : t - candidate;
                    if (dist < best_dist) { best_dist = dist; best = candidate; }
                }
            }
            if (static_cast<uint64_t>(end) > prev_end) prev_end = static_cast<uint64_t>(end);
        }
        fclose(f);
        uint64_t tail_lo = prev_end > lo ? prev_end : lo;
        if (hi > tail_lo && hi - tail_lo >= size) {
            uint64_t candidate = (tail_lo + 0xfffULL) & ~0xfffULL;
            if (candidate + size <= hi) {
                uint64_t dist = candidate > t ? candidate - t : t - candidate;
                if (dist < best_dist) { best_dist = dist; best = candidate; }
            }
        }
        if (!best) break;
        int fd = static_cast<int>(syscall(__NR_memfd_create, "fluxrec_hook", MFD_CLOEXEC));
        if (fd < 0) {
            LOGE("hook: memfd_create failed errno=%d (%s)", errno, strerror(errno));
            return nullptr;
        }
        if (ftruncate(fd, static_cast<off_t>(size)) != 0) {
            const int err = errno;
            close(fd);
            LOGE("hook: ftruncate failed errno=%d (%s)", err, strerror(err));
            return nullptr;
        }
        void *p = mmap(reinterpret_cast<void *>(static_cast<uintptr_t>(best)), size,
                       PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_FIXED_NOREPLACE, fd, 0);
        const int err = p == MAP_FAILED ? errno : 0;
        close(fd);
        if (p != MAP_FAILED) {
            LOGI("hook: mapped trampoline at %p near %p dist=0x%llx", p, target,
                 static_cast<unsigned long long>(best_dist));
            return p;
        }
        if (err != EEXIST) {
            LOGE("hook: memfd mmap near %p failed errno=%d (%s)", target, err, strerror(err));
            return nullptr;
        }
    }
    LOGE("hook: no free hole within 1.5GB of %p", target);
    return nullptr;
}
'''
replace_between('static void *fluxrec_map_near(void *target, size_t size) {',
                'static bool fluxrec_install_inline_hook(void *target, void *replacement, void **original) {',
                new_map)

s = s.replace('struct timespec req{5, 0};', 'struct timespec req{0, 300000000};', 1)
open(p, 'w').write(s)
print('patched gotfix78')
with open('.github/scripts/gotfix95_patch.py', 'a') as f:
    f.write("\nexec(compile(open('.github/scripts/gotfix97_patch.py').read(), 'gotfix97_patch.py', 'exec'))\n")
