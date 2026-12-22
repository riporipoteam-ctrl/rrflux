p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:60]))
    s = s.replace(old, new, 1)

def replace_between(start_marker, end_marker, new_text):
    global s
    a = s.find(start_marker)
    if a < 0:
        raise SystemExit('start missing ' + start_marker[:40])
    b = s.find(end_marker, a + len(start_marker))
    if b < 0:
        raise SystemExit('end missing ' + end_marker[:40])
    s = s[:a] + new_text + s[b:]

rep('#include <sys/mman.h>',
    '#include <fcntl.h>\n#include <sys/mman.h>\n#include <sys/syscall.h>')

new_map = r'''#ifndef MFD_CLOEXEC
#define MFD_CLOEXEC 0x0001U
#endif
#ifndef MAP_FIXED_NOREPLACE
#define MAP_FIXED_NOREPLACE 0x100000
#endif
#ifndef __NR_memfd_create
#define __NR_memfd_create 279
#endif

static void *fluxrec_map_near(void *target, size_t size) {
    uintptr_t t = reinterpret_cast<uintptr_t>(target);
    uintptr_t base = t & ~static_cast<uintptr_t>(0xfff);
    int last_errno = 0;
    for (int step = 1; step <= 64; ++step) {
        for (int d = 0; d < 2; ++d) {
            intptr_t delta = static_cast<intptr_t>(step) * 0x200000;
            uintptr_t hint = d == 0 ? base - static_cast<uintptr_t>(delta)
                                    : base + static_cast<uintptr_t>(delta);
            if (hint < 0x100000) continue;
            int fd = static_cast<int>(syscall(__NR_memfd_create, "fluxrec_hook", MFD_CLOEXEC));
            if (fd < 0) {
                last_errno = errno;
                LOGE("hook: memfd_create failed errno=%d (%s)", last_errno, strerror(last_errno));
                return nullptr;
            }
            if (ftruncate(fd, static_cast<off_t>(size)) != 0) {
                last_errno = errno;
                close(fd);
                continue;
            }
            void *p = mmap(reinterpret_cast<void *>(hint), size, PROT_READ | PROT_WRITE,
                           MAP_PRIVATE | MAP_FIXED_NOREPLACE, fd, 0);
            last_errno = p == MAP_FAILED ? errno : 0;
            close(fd);
            if (p == MAP_FAILED) continue;
            int64_t dist = static_cast<int64_t>(reinterpret_cast<uintptr_t>(p)) -
                           static_cast<int64_t>(t);
            if (dist > -0x60000000LL && dist < 0x60000000LL) {
                LOGI("hook: mapped trampoline at %p near %p", p, target);
                return p;
            }
            munmap(p, size);
            last_errno = ERANGE;
        }
    }
    LOGE("hook: near mmap failed for %p errno=%d (%s)", target, last_errno, strerror(last_errno));
    return nullptr;
}
'''
replace_between('static void *fluxrec_map_near(void *target, size_t size) {',
                'static bool fluxrec_install_inline_hook(void *target, void *replacement, void **original) {',
                new_map)

rep('''    __builtin___clear_cache(reinterpret_cast<char *>(tramp), reinterpret_cast<char *>(tramp) + 32);

    const uintptr_t page_start = reinterpret_cast<uintptr_t>(target) & ~(page - 1);''',
'''    __builtin___clear_cache(reinterpret_cast<char *>(tramp), reinterpret_cast<char *>(tramp) + 32);
    if (mprotect(mem, page, PROT_READ | PROT_EXEC) != 0) {
        const int rx_errno = errno;
        LOGE("hook: trampoline mprotect RX failed errno=%d (%s)", rx_errno, strerror(rx_errno));
        munmap(mem, page);
        return false;
    }

    const uintptr_t page_start = reinterpret_cast<uintptr_t>(target) & ~(page - 1);''')

open(p, 'w').write(s)
print('patched gotfix77')
