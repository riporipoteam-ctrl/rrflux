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

s = s.replace('#include <android/log.h>\n#include <sys/mman.h>',
              '#include <android/log.h>\n#include <errno.h>\n#include <stdio.h>\n#include <sys/mman.h>\n#include <time.h>', 1)

new_android = r'''static bool is_adrp_insn(uint32_t ins) {
    return (ins & 0x9f000000u) == 0x90000000u;
}

static bool is_pcrel_insn(uint32_t ins) {
    if ((ins & 0x7c000000u) == 0x14000000u) return true;  // B / BL
    if ((ins & 0xff000010u) == 0x54000000u) return true;  // B.cond
    if ((ins & 0x7f000000u) == 0x34000000u) return true;  // CBZ / CBNZ
    if ((ins & 0x7f000000u) == 0x36000000u) return true;  // TBZ / TBNZ
    if ((ins & 0x9f000000u) == 0x10000000u) return true;  // ADR
    if ((ins & 0xbf000000u) == 0x18000000u) return true;  // LDR literal
    if ((ins & 0x3f000000u) == 0x1c000000u) return true;  // LDR literal FP
    if ((ins & 0xff000000u) == 0x98000000u) return true;  // LDRSW literal
    return false;
}

static uint32_t relocate_adrp(uint32_t ins, uintptr_t old_pc, uintptr_t new_pc, bool &ok) {
    int32_t imm21 = static_cast<int32_t>((((ins >> 5) & 0x7ffffu) << 2) | ((ins >> 29) & 3u));
    if (imm21 & 0x100000) imm21 |= ~0x1fffff;
    int64_t target_page = static_cast<int64_t>(old_pc & ~static_cast<uintptr_t>(0xfff)) +
                          static_cast<int64_t>(imm21) * 4096;
    int64_t new_imm = (target_page - static_cast<int64_t>(new_pc & ~static_cast<uintptr_t>(0xfff))) / 4096;
    if (new_imm < -(1 << 20) || new_imm > ((1 << 20) - 1)) {
        ok = false;
        return ins;
    }
    uint32_t enc = static_cast<uint32_t>(new_imm) & 0x1fffffu;
    return (ins & 0x9f00001fu) | ((enc & 3u) << 29) | (((enc >> 2) & 0x7ffffu) << 5);
}

static bool fluxrec_addr_executable(void *addr) {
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

static void *fluxrec_map_near(void *target, size_t size) {
    uintptr_t t = reinterpret_cast<uintptr_t>(target);
    for (int step = 1; step <= 48; ++step) {
        for (int d = 0; d < 2; ++d) {
            intptr_t hint = static_cast<intptr_t>(t) + (d == 0 ? -1 : 1) * static_cast<intptr_t>(step) * 0x200000;
            if (hint <= 0x10000) continue;
            void *p = mmap(reinterpret_cast<void *>(hint), size, PROT_READ | PROT_WRITE | PROT_EXEC,
                           MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
            if (p == MAP_FAILED) continue;
            int64_t dist = static_cast<int64_t>(reinterpret_cast<uintptr_t>(p)) - static_cast<int64_t>(t);
            if (dist > -0x70000000LL && dist < 0x70000000LL) return p;
            munmap(p, size);
        }
    }
    return nullptr;
}

static bool fluxrec_install_inline_hook(void *target, void *replacement, void **original) {
    if (!target || !replacement || !original) return false;
    Dl_info info{};
    if (!dladdr(target, &info) || !info.dli_fbase) {
        LOGE("hook: target %p is not in a loaded module", target);
        return false;
    }
    uint32_t words[4];
    memcpy(words, target, sizeof(words));
    LOGI("hook: target=%p module=%s words=%08x %08x %08x %08x", target,
         info.dli_fname ? info.dli_fname : "?", words[0], words[1], words[2], words[3]);
    for (int i = 0; i < 4; ++i) {
        if (is_adrp_insn(words[i])) continue;
        if (is_pcrel_insn(words[i])) {
            LOGE("hook: pc-relative instruction %d (%08x), not patching %p", i, words[i], target);
            return false;
        }
    }
    const size_t page = static_cast<size_t>(sysconf(_SC_PAGESIZE));
    void *mem = fluxrec_map_near(target, page);
    if (!mem) {
        LOGE("hook: near mmap failed for %p", target);
        return false;
    }
    uint32_t *tramp = static_cast<uint32_t *>(mem);
    bool ok = true;
    for (int i = 0; i < 4; ++i) {
        tramp[i] = is_adrp_insn(words[i])
            ? relocate_adrp(words[i], reinterpret_cast<uintptr_t>(target) + i * 4,
                            reinterpret_cast<uintptr_t>(tramp) + i * 4, ok)
            : words[i];
    }
    if (!ok) {
        LOGE("hook: adrp relocation out of range");
        munmap(mem, page);
        return false;
    }
    tramp[4] = 0x58000051u;  // ldr x17, #8
    tramp[5] = 0xd61f0220u;  // br x17
    uint64_t back = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(target) + sizeof(words));
    memcpy(&tramp[6], &back, sizeof(back));
    __builtin___clear_cache(reinterpret_cast<char *>(tramp), reinterpret_cast<char *>(tramp) + 32);

    const uintptr_t page_start = reinterpret_cast<uintptr_t>(target) & ~(page - 1);
    const size_t span = ((reinterpret_cast<uintptr_t>(target) + 16) - page_start + page - 1) & ~(page - 1);
    if (mprotect(reinterpret_cast<void *>(page_start), span, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
        LOGE("hook: mprotect failed for %p", target);
        munmap(mem, page);
        return false;
    }
    uint32_t patch[4];
    patch[0] = 0x58000051u;  // ldr x17, #8
    patch[1] = 0xd61f0220u;  // br x17
    uint64_t dest = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(replacement));
    memcpy(&patch[2], &dest, sizeof(dest));
    memcpy(target, patch, sizeof(patch));
    __builtin___clear_cache(reinterpret_cast<char *>(target), reinterpret_cast<char *>(target) + 16);
    *original = tramp;
    LOGI("hook: installed %p -> %p tramp=%p", target, replacement, mem);
    return true;
}

'''
replace_between('static bool is_pcrel_insn(uint32_t ins) {', '\n#elif defined(__APPLE__)', new_android)

new_hook_method = r'''bool hook_method(const void *method, void *replacement, void **original, const char *label) {
    if (!method) {
        LOGE("method not found: %s", label);
        return false;
    }
    void *address = nullptr;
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
        if (hook_fail_logs < 2) {
            LOGI("fluxrec: field %d %p module=%s exec=%d", i, candidate,
                 in_mod ? (di.dli_fname ? di.dli_fname : "?") : "-", exec ? 1 : 0);
        }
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
    ++hook_fail_logs;
#else
    address = *reinterpret_cast<void *const *>(method);
    if (!address) {
        LOGE("method has no code pointer: %s", label);
        return false;
    }
    install_code_hook(address, replacement, original);
#endif
    LOGI("hooked %s at %p -> %p", label, address, original ? *original : nullptr);
    return true;
}'''
replace_between('bool hook_method(const void *method', '\n\nstd::string read_ascii_uri', new_hook_method)

new_bootstrap = r'''void *bootstrap(void *) {
    bool attached = false;
    bool pause_done = false;
    for (int attempt = 0; attempt < 300; ++attempt) {
        if (!bind_api()) {
            if (il2cpp_handle) {
                dlclose(il2cpp_handle);
                il2cpp_handle = nullptr;
            }
            sleep(1);
            continue;
        }
        Dl_info info{};
        uintptr_t base = 0;
        if (dladdr(reinterpret_cast<void *>(api.domain_get), &info) && info.dli_fbase) {
            base = reinterpret_cast<uintptr_t>(info.dli_fbase);
        }
        void *domain = base ? *reinterpret_cast<void **>(base + 0x1b706540) : nullptr;
        void *flag = base ? *reinterpret_cast<void **>(base + 0x1b7054e8) : nullptr;
        void *cur = api.thread_current ? api.thread_current() : nullptr;
        if (attempt < 8 || (attempt % 20) == 0) {
            LOGI("fluxrec: attempt=%d base=%p domain=%p flag=%p cur=%p", attempt,
                 reinterpret_cast<void *>(base), domain, flag, cur);
        }
        if (domain && !attached) {
            void *thread = api.thread_attach(domain);
            LOGI("fluxrec: thread_attach(%p) -> %p", domain, thread);
            attached = thread != nullptr;
        }
        if (attached && !pause_done) {
            pause_done = true;
            LOGI("fluxrec: post-attach settle wait");
            struct timespec req{5, 0};
            struct timespec rem{0, 0};
            while (nanosleep(&req, &rem) == -1 && errno == EINTR) req = rem;
            continue;
        }
        if (attached && install_hooks()) {
            LOGI("Flux Rec mobile hooks active");
            return nullptr;
        }
        sleep(1);
    }
    LOGE("Flux Rec mobile hooks could not be installed");
    return nullptr;
}'''
replace_between('void *bootstrap(void *) {', '\n}  // namespace', new_bootstrap)

open(p, 'w').write(s)
print('patched gotfix76')
