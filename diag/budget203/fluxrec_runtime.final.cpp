#include <dirent.h>
#include <algorithm>
#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <errno.h>
#include <zlib.h>

#include <algorithm>
#include <map>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

#if defined(__ANDROID__)
#include <android/log.h>
#include <errno.h>
#include <stdio.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <time.h>
#include <fcntl.h>
#include <signal.h>
#include <ucontext.h>
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "FLUXREC", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "FLUXREC", __VA_ARGS__)
#define IL2CPP_LIBRARY "libil2cpp.so"

static bool is_adrp_insn(uint32_t ins) {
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

#ifndef MFD_CLOEXEC
#define MFD_CLOEXEC 0x0001U
#endif
#ifndef MAP_FIXED_NOREPLACE
#define MAP_FIXED_NOREPLACE 0x100000
#endif
#ifndef __NR_memfd_create
#define __NR_memfd_create 279
#endif

static void *fluxrec_map_near(void *target, size_t size) {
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
    if (mprotect(mem, page, PROT_READ | PROT_EXEC) != 0) {
        const int rx_errno = errno;
        LOGE("hook: trampoline mprotect RX failed errno=%d (%s)", rx_errno, strerror(rx_errno));
        munmap(mem, page);
        return false;
    }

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


#elif defined(__APPLE__)
#include <stdio.h>
#include "dobby.h"
#define LOGI(...) do { fprintf(stderr, "[FLUXREC] "); fprintf(stderr, __VA_ARGS__); fprintf(stderr, "\n"); } while (0)
#define LOGE(...) do { fprintf(stderr, "[FLUXREC ERROR] "); fprintf(stderr, __VA_ARGS__); fprintf(stderr, "\n"); } while (0)
#define IL2CPP_LIBRARY nullptr
static void install_code_hook(void *target, void *replacement, void **original) {
    DobbyHook(target, replacement, original);
}
#else
#error Flux Rec mobile runtime supports Android and iOS only.
#endif

namespace {

using DomainGet = void *(*)();
using DomainGetAssemblies = const void **(*)(const void *, size_t *);
using AssemblyGetImage = const void *(*)(const void *);
using ImageGetClassCount = size_t (*)(const void *);
using ImageGetClass = void *(*)(const void *, size_t);
using ClassGetName = const char *(*)(void *);
using ClassGetNamespace = const char *(*)(void *);
using ClassGetMethods = const void *(*)(void *, void **);
using ClassGetFields = void *(*)(void *, void **);
using ClassGetParent = void *(*)(void *);
using MethodGetName = const char *(*)(const void *);
using MethodGetParamCount = uint32_t (*)(const void *);
using MethodGetReturnType = const void *(*)(const void *);
using MethodGetFlags = uint32_t (*)(const void *, uint32_t *);
using TypeGetName = char *(*)(const void *);
using FieldGetName = const char *(*)(void *);
using FieldGetType = const void *(*)(void *);
using FieldGetValue = void (*)(void *, void *, void *);
using FieldSetValue = void (*)(void *, void *, void *);
using ObjectGetClass = void *(*)(void *);
using ObjectNew = void *(*)(void *);
using StringNew = void *(*)(const char *);
using RuntimeInvoke = void *(*)(const void *, void *, void **, void **);
using Il2CppFree = void (*)(void *);
using ThreadAttach = void *(*)(void *);
using ThreadCurrent = void *(*)();

struct Api {
    DomainGet domain_get{};
    DomainGetAssemblies domain_get_assemblies{};
    AssemblyGetImage assembly_get_image{};
    ImageGetClassCount image_get_class_count{};
    ImageGetClass image_get_class{};
    ClassGetName class_get_name{};
    ClassGetNamespace class_get_namespace{};
    ClassGetMethods class_get_methods{};
    ClassGetFields class_get_fields{};
    ClassGetParent class_get_parent{};
    MethodGetName method_get_name{};
    MethodGetParamCount method_get_param_count{};
    MethodGetReturnType method_get_return_type{};
    MethodGetFlags method_get_flags{};
    TypeGetName type_get_name{};
    FieldGetName field_get_name{};
    FieldGetType field_get_type{};
    FieldGetValue field_get_value{};
    FieldSetValue field_set_value{};
    ObjectGetClass object_get_class{};
    ObjectNew object_new{};
    StringNew string_new{};
    RuntimeInvoke runtime_invoke{};
    Il2CppFree free{};
    ThreadAttach thread_attach{};
    ThreadCurrent thread_current{};
} api;

void *il2cpp_handle;

template <typename T>
bool bind(T &slot, const char *name) {
    slot = reinterpret_cast<T>(dlsym(il2cpp_handle, name));
    if (!slot) LOGE("missing IL2CPP export %s", name);
    return slot != nullptr;
}

bool bind_api() {
    il2cpp_handle = dlopen(IL2CPP_LIBRARY, RTLD_NOW);
    if (!il2cpp_handle) return false;
    return bind(api.domain_get, "il2cpp_domain_get") &&
           bind(api.domain_get_assemblies, "il2cpp_domain_get_assemblies") &&
           bind(api.assembly_get_image, "il2cpp_assembly_get_image") &&
           bind(api.image_get_class_count, "il2cpp_image_get_class_count") &&
           bind(api.image_get_class, "il2cpp_image_get_class") &&
           bind(api.class_get_name, "il2cpp_class_get_name") &&
           bind(api.class_get_namespace, "il2cpp_class_get_namespace") &&
           bind(api.class_get_methods, "il2cpp_class_get_methods") &&
           bind(api.class_get_fields, "il2cpp_class_get_fields") &&
           bind(api.class_get_parent, "il2cpp_class_get_parent") &&
           bind(api.method_get_name, "il2cpp_method_get_name") &&
           bind(api.method_get_param_count, "il2cpp_method_get_param_count") &&
           bind(api.method_get_return_type, "il2cpp_method_get_return_type") &&
           bind(api.method_get_flags, "il2cpp_method_get_flags") &&
           bind(api.type_get_name, "il2cpp_type_get_name") &&
           bind(api.field_get_name, "il2cpp_field_get_name") &&
           bind(api.field_get_type, "il2cpp_field_get_type") &&
           bind(api.field_get_value, "il2cpp_field_get_value") &&
           bind(api.field_set_value, "il2cpp_field_set_value") &&
           bind(api.object_get_class, "il2cpp_object_get_class") &&
           bind(api.object_new, "il2cpp_object_new") &&
           bind(api.string_new, "il2cpp_string_new") &&
           bind(api.runtime_invoke, "il2cpp_runtime_invoke") &&
           bind(api.free, "il2cpp_free") &&
           bind(api.thread_attach, "il2cpp_thread_attach") &&
           bind(api.thread_current, "il2cpp_thread_current");
}

std::vector<void *> all_classes() {
    std::vector<void *> out;
    const void *domain = api.domain_get();
    if (!domain) return out;
    size_t assembly_count = 0;
    auto assemblies = api.domain_get_assemblies(domain, &assembly_count);
    if (!assemblies) return out;
    for (size_t a = 0; a < assembly_count; ++a) {
        if (!assemblies[a]) continue;
        const void *image = api.assembly_get_image(assemblies[a]);
        if (!image) continue;
        size_t count = api.image_get_class_count(image);
        for (size_t i = 0; i < count; ++i) {
            if (void *klass = api.image_get_class(image, i)) out.push_back(klass);
        }
    }
    return out;
}

void *find_class(const std::vector<void *> &classes, const char *name, const char *namesp = nullptr) {
    for (void *klass : classes) {
        const char *candidate = api.class_get_name(klass);
        const char *candidate_ns = api.class_get_namespace(klass);
        if (candidate && strcmp(candidate, name) == 0 &&
            (!namesp || (candidate_ns && strcmp(candidate_ns, namesp) == 0))) return klass;
    }
    return nullptr;
}

const void *find_method(void *klass, const char *name, int parameter_count) {
    if (!klass) return nullptr;
    void *iter = nullptr;
    while (const void *method = api.class_get_methods(klass, &iter)) {
        const char *candidate = api.method_get_name(method);
        if (candidate && strcmp(candidate, name) == 0 &&
            static_cast<int>(api.method_get_param_count(method)) == parameter_count) return method;
    }
    return nullptr;
}

std::string type_name(const void *type) {
    char *raw = type ? api.type_get_name(type) : nullptr;
    if (!raw) return {};
    std::string result(raw);
    api.free(raw);
    return result;
}

void *find_field(void *klass, const char *exact, const char *type_fragment = nullptr) {
    for (void *current = klass; current; current = api.class_get_parent(current)) {
        void *iter = nullptr;
        while (void *field = api.class_get_fields(current, &iter)) {
            const char *name = api.field_get_name(field);
            if (exact && name && (strcmp(name, exact) == 0 || strstr(name, exact) != nullptr)) return field;
            if (type_fragment && type_name(api.field_get_type(field)).find(type_fragment) != std::string::npos) return field;
        }
    }
    return nullptr;
}

bool hook_method(const void *method, void *replacement, void **original, const char *label) {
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
}

std::string read_ascii_uri(void *value) {
    if (!value) return {};
    const auto *raw = static_cast<const uint8_t *>(value);
    int32_t length = *reinterpret_cast<const int32_t *>(raw + 0x10);
    if (length <= 0 || length > 8192) return {};
    const auto *chars = reinterpret_cast<const uint16_t *>(raw + 0x14);
    std::string result;
    result.reserve(static_cast<size_t>(length));
    for (int32_t i = 0; i < length; ++i) {
        if (chars[i] <= 0x20 || chars[i] >= 0x7f) return {};
        result.push_back(static_cast<char>(chars[i]));
    }
    return result;
}

bool use_configured_name_server(std::string &url) {
    constexpr std::string_view scheme = "https://";
    constexpr std::string_view target = FLUXREC_SERVER_HOST;
    if (url.compare(0, scheme.size(), scheme) != 0 || target.empty() ||
        target.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-") != std::string_view::npos) {
        return false;
    }
    const auto authority_end = url.find_first_of("/?#", scheme.size());
    const auto authority = std::string_view(url).substr(scheme.size(), authority_end == std::string::npos
                                                        ? std::string_view::npos : authority_end - scheme.size());
    if (authority != "ns.rec.net" && authority != "ns.rec.net:443") return false;
    url.replace(scheme.size(), authority.size(), target);
    return true;
}

using HttpSend = void *(*)(void *, void *);
HttpSend original_http_send;
void *uri_field;
const void *uri_to_string;
const void *uri_ctor;
void *uri_class;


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

// ---- gotfix203: CF -> CMO failover latch (PC parity) ----
static std::mutex flux_fo_lock;
static int flux_fo_streak = 0;
static bool flux_fo_latched = false;
static std::map<void *, std::string> flux_fo_pending;
static const char *flux_fo_cmo_host = "vm-server.madebycmo.com";

static bool flux_fo_is_cf_game_host(const std::string &host) {
    static const std::string suffix = ".ripo-ripoteam.workers.dev";
    if (host.size() <= suffix.size() ||
        host.compare(host.size() - suffix.size(), suffix.size(), suffix) != 0) return false;
    const std::string label = host.substr(0, host.size() - suffix.size());
    return label != "img" && label != "cdn" && label != "ai" &&
           label.find('.') == std::string::npos;
}

static bool flux_fo_disabled() {
    return access("/data/data/com.AgainstGravity.RecRoom/files/fluxrec_nofailover", F_OK) == 0;
}

static bool flux_fo_is_latched() {
    std::lock_guard<std::mutex> guard(flux_fo_lock);
    return flux_fo_latched;
}

static void flux_fo_remember(void *request, const std::string &url) {
    if (!request || !response_field || !status_field) return;
    std::string host, path;
    if (!flux_parse_host_path(url, host, path)) return;
    if (!flux_fo_is_cf_game_host(host)) return;
    std::lock_guard<std::mutex> guard(flux_fo_lock);
    if (flux_fo_latched) return;
    if (flux_fo_pending.size() >= 4096) flux_fo_pending.erase(flux_fo_pending.begin());
    flux_fo_pending[request] = url;
}

static void flux_fo_capture(void *request) {
    if (!request) return;
    {
        std::lock_guard<std::mutex> guard(flux_fo_lock);
        auto found = flux_fo_pending.find(request);
        if (found == flux_fo_pending.end()) return;
        flux_fo_pending.erase(found);
    }
    void *response = nullptr;
    if (response_field) api.field_get_value(request, response_field, &response);
    const int status = response ? flux_response_status(response) : 0;
    bool latch_now = false;
    {
        std::lock_guard<std::mutex> guard(flux_fo_lock);
        if (flux_fo_latched) return;
        if (status <= 0 || status >= 500) {
            if (++flux_fo_streak >= 3) {
                flux_fo_latched = true;
                latch_now = true;
            }
        } else if (status < 400) {
            flux_fo_streak = 0;
        }
    }
    if (latch_now) {
        LOGI("fluxrec: [FAILOVER] Cloudflare failing; future requests -> CMO %s "
             "(failed requests not replayed)", flux_fo_cmo_host);
    }
}

static bool flux_fo_rewrite(std::string &url) {
    // Only called once latched. Returns true when url now points at CMO.
    const size_t scheme_end = url.find("://");
    if (scheme_end == std::string::npos) return false;
    const std::string scheme = flux_lower_copy(url.substr(0, scheme_end));
    if (scheme != "http" && scheme != "https") return false;  // wss stays CF
    const size_t auth_start = scheme_end + 3;
    const size_t auth_end = url.find_first_of("/?#", auth_start);
    std::string authority = url.substr(
        auth_start, auth_end == std::string::npos ? std::string::npos : auth_end - auth_start);
    const size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    const size_t colon = authority.find(':');
    const std::string host = flux_lower_copy(
        colon == std::string::npos ? authority : authority.substr(0, colon));
    const std::string rest =
        auth_end == std::string::npos ? "/" : url.substr(auth_end);
    std::string path = rest;
    const size_t cut = path.find_first_of("?#");
    if (cut != std::string::npos) path.resize(cut);
    const bool is_ns = host == "ns.rec.net";
    if (!is_ns && !flux_fo_is_cf_game_host(host)) return false;
    if (flux_lower_copy(path).rfind("/connect/token", 0) == 0) return false;
    url = std::string("https://") + flux_fo_cmo_host + rest;
    return true;
}

static void hook_call_callback(void *request) {
    if (original_call_callback) original_call_callback(request);
    flux_fo_capture(request);
    flux_budget_capture(request);
}

static bool fluxrec_path_exists(const char *path) { return access(path, F_OK) == 0; }
static void *fluxrec_hold_uri = nullptr;
extern "C" long time(long *t);

static bool fluxrec_http_rewrite(std::string &url) {
    bool changed = false;
    size_t vp = url.find("v=20260323.01");
    if (vp != std::string::npos) {
        url.replace(vp, 13, "v=20260323.14");
        changed = true;
    }
    if (flux_fo_is_latched() && !flux_fo_disabled() && flux_fo_rewrite(url)) {
        return true;
    }
    if (use_configured_name_server(url)) {
        if (url.compare(0, 8, "https://") == 0) url.replace(0, 8, "http://");
        return true;
    }
    if (url.compare(0, 6, "wss://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        url.replace(0, 6, "ws://");
        return true;
    }
    if (url.compare(0, 8, "https://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        url.replace(0, 8, "http://");
        if (url.find("/outfits/me") != std::string::npos && url.find('?') == std::string::npos) {
            static unsigned long fluxrec_cb = 0;
            unsigned long stamp = (unsigned long)time(nullptr) + (++fluxrec_cb);
            url += "?fluxrec=" + std::to_string(stamp);
        }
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
            if (flux_budget_replay(request, url)) {
                LOGI("fluxrec: budget replay url=[%s]", url.c_str());
                return request;
            }
            flux_budget_remember(request, url);
            flux_fo_remember(request, url);
        }
    }
    void *result = original_http_send(request, method);
    LOGI("fluxrec: original_http_send returned %p", result);
    return result;
}
using PhotonFactory = void *(*)(void *);
PhotonFactory original_photon_factory;

void set_string_field(void *object, void *klass, const char *name, const char *value) {
    if (void *field = find_field(klass, name)) {
        void *string = api.string_new(value);
        api.field_set_value(object, field, &string);
    }
}

void *hook_photon_factory(void *self) {
    void *settings = original_photon_factory(self);
    if (!settings) return settings;
    void *klass = api.object_get_class(settings);
    set_string_field(settings, klass, "AppIdRealtime", FLUXREC_PHOTON_REALTIME);
    set_string_field(settings, klass, "AppIdVoice", FLUXREC_PHOTON_VOICE);
    set_string_field(settings, klass, "AppIdChat", FLUXREC_PHOTON_CHAT);
    set_string_field(settings, klass, "FixedRegion", FLUXREC_PHOTON_REGION);
    if (void *field = find_field(klass, "UseNameServer")) {
        bool enabled = true;
        api.field_set_value(settings, field, &enabled);
    }
    LOGI("Photon configured: region=%s realtime=%s voice=%s", FLUXREC_PHOTON_REGION,
         FLUXREC_PHOTON_REALTIME, FLUXREC_PHOTON_VOICE);
    return settings;
}

const void *find_photon_factory(const std::vector<void *> &classes) {
    for (void *klass : classes) {
        void *iter = nullptr;
        while (const void *method = api.class_get_methods(klass, &iter)) {
            if (api.method_get_param_count(method) != 0) continue;
            uint32_t implementation = 0;
            uint32_t flags = api.method_get_flags(method, &implementation);
            if ((flags & 0x10u) != 0) continue;
            std::string returned = type_name(api.method_get_return_type(method));
            if (returned.find("Photon.Realtime.AppSettings") != std::string::npos) return method;
        }
    }
    return nullptr;
}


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

bool install_hooks() {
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
    return http_ok && photon_ok;
}


// --- hook-side pack extraction for phones without root ---
static const char *kFluxPackDir = "/data/data/com.AgainstGravity.RecRoom/files/pack";
static const char *kFluxPackDone = "/data/data/com.AgainstGravity.RecRoom/files/pack/.fluxrec_pack_done";

static uint32_t flux_rd32(const uint8_t *p) { uint32_t v = 0; memcpy(&v, p, 4); return v; }
static uint16_t flux_rd16(const uint8_t *p) { uint16_t v = 0; memcpy(&v, p, 2); return v; }

static void flux_mkdirs(const std::string &path) {
    std::string cur;
    for (size_t i = 1; i <= path.size(); ++i) {
        if (i == path.size() || path[i] == '/') {
            cur = path.substr(0, i);
            if (!cur.empty()) mkdir(cur.c_str(), 0755);
        }
    }
}

static bool flux_write_small(const std::string &path, const char *data, size_t len) {
    int fd = open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return false;
    ssize_t w = write(fd, data, len);
    close(fd);
    return w == (ssize_t)len;
}

static bool flux_extract_entry(int zfd, uint64_t data_off, uint32_t comp_size, uint32_t method,
                               uint32_t uncomp_size, const std::string &dest) {
    struct stat st{};
    if (stat(dest.c_str(), &st) == 0 && st.st_size > 0 && (uint32_t)st.st_size == uncomp_size) return true;
    size_t slash = dest.rfind('/');
    if (slash != std::string::npos) flux_mkdirs(dest.substr(0, slash));
    int out = open(dest.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (out < 0) return false;
    bool ok = true;
    if (method == 0) {
        static uint8_t sbuf[131072];
        uint64_t pos = data_off;
        uint32_t left = comp_size;
        while (left > 0) {
            size_t n = left > sizeof(sbuf) ? sizeof(sbuf) : (size_t)left;
            ssize_t r = pread(zfd, sbuf, n, (off_t)pos);
            if (r <= 0) { ok = false; break; }
            ssize_t w = write(out, sbuf, (size_t)r);
            if (w != r) { ok = false; break; }
            pos += (uint64_t)r;
            left -= (uint32_t)r;
        }
    } else if (method == 8) {
        z_stream zs{};
        if (inflateInit2(&zs, -MAX_WBITS) != Z_OK) { close(out); return false; }
        static uint8_t ibuf[131072];
        static uint8_t obuf[131072];
        uint64_t pos = data_off;
        uint32_t left = comp_size;
        bool done = false;
        while (ok && !done && left > 0) {
            size_t n = left > sizeof(ibuf) ? sizeof(ibuf) : (size_t)left;
            ssize_t r = pread(zfd, ibuf, n, (off_t)pos);
            if (r <= 0) { ok = false; break; }
            pos += (uint64_t)r;
            left -= (uint32_t)r;
            zs.next_in = ibuf;
            zs.avail_in = (uInt)r;
            while (ok) {
                zs.next_out = obuf;
                zs.avail_out = (uInt)sizeof(obuf);
                int zr = inflate(&zs, Z_NO_FLUSH);
                if (zr != Z_OK && zr != Z_STREAM_END) { ok = false; break; }
                size_t have = sizeof(obuf) - zs.avail_out;
                if (have > 0) {
                    ssize_t w = write(out, obuf, have);
                    if (w != (ssize_t)have) { ok = false; break; }
                }
                if (zr == Z_STREAM_END) { done = true; break; }
                if (zs.avail_in == 0) break;
            }
        }
        if (ok && !done) ok = false;
        inflateEnd(&zs);
    } else {
        ok = false;
    }
    close(out);
    if (!ok) unlink(dest.c_str());
    return ok;
}

static size_t flux_extract_zip_apk(const std::string &apk, size_t &files, size_t &bundles) {
    size_t failed = 0;
    int fd = open(apk.c_str(), O_RDONLY);
    if (fd < 0) { LOGI("fluxrec: pack skip apk=%s errno=%d", apk.c_str(), errno); return 0; }
    struct stat st{};
    if (fstat(fd, &st) != 0) { close(fd); return 1; }
    uint64_t fsz = (uint64_t)st.st_size;
    size_t tail = fsz < 70000 ? (size_t)fsz : 70000;
    std::vector<uint8_t> buf(tail);
    if (tail == 0 || pread(fd, buf.data(), tail, (off_t)(fsz - tail)) != (ssize_t)tail) { close(fd); return 1; }
    int64_t eocd = -1;
    for (int64_t i = (int64_t)tail - 22; i >= 0; --i) {
        if (buf[(size_t)i] == 0x50 && buf[(size_t)i + 1] == 0x4b && buf[(size_t)i + 2] == 0x05 && buf[(size_t)i + 3] == 0x06) { eocd = i; break; }
    }
    if (eocd < 0) { LOGI("fluxrec: pack skip apk=%s (no eocd)", apk.c_str()); close(fd); return 0; }
    uint32_t cd_size = flux_rd32(&buf[(size_t)eocd + 12]);
    uint32_t cd_off = flux_rd32(&buf[(size_t)eocd + 16]);
    if (cd_size == 0) { close(fd); return 0; }
    std::vector<uint8_t> cd(cd_size);
    if (pread(fd, cd.data(), cd_size, (off_t)cd_off) != (ssize_t)cd_size) { close(fd); return 1; }
    size_t pos = 0;
    size_t base_files = files, base_bundles = bundles;
    while (pos + 46 <= (size_t)cd_size) {
        const uint8_t *e = &cd[pos];
        if (flux_rd32(e) != 0x02014b50u) break;
        uint16_t method = flux_rd16(e + 10);
        uint32_t comp_size = flux_rd32(e + 20);
        uint32_t uncomp_size = flux_rd32(e + 24);
        uint16_t nlen = flux_rd16(e + 28);
        uint16_t elen = flux_rd16(e + 30);
        uint16_t clen = flux_rd16(e + 32);
        uint32_t loff = flux_rd32(e + 42);
        if (pos + 46 + nlen > (size_t)cd_size) break;
        std::string name(reinterpret_cast<const char *>(e + 46), nlen);
        pos += 46 + (size_t)nlen + (size_t)elen + (size_t)clen;
        std::string rel;
        if (name.size() > 7 && name.compare(0, 7, "assets/") == 0) rel = name.substr(7);
        else if (name.size() > 7 && name.compare(name.size() - 7, 7, ".bundle") == 0) rel = name;
        else continue;
        if (rel.empty() || rel.back() == '/') continue;
        uint8_t lh[30];
        if (pread(fd, lh, 30, (off_t)loff) != 30) { failed++; continue; }
        if (flux_rd32(lh) != 0x04034b50u) { failed++; continue; }
        uint16_t lnl = flux_rd16(lh + 26);
        uint16_t lel = flux_rd16(lh + 28);
        uint64_t data_off = (uint64_t)loff + 30 + (uint64_t)lnl + (uint64_t)lel;
        std::string dest = std::string(kFluxPackDir) + "/" + rel;
        bool is_bundle = rel.size() > 7 && rel.compare(rel.size() - 7, 7, ".bundle") == 0;
        if (!flux_extract_entry(fd, data_off, comp_size, method, uncomp_size, dest)) { failed++; continue; }
        files++;
        if (is_bundle) {
            bundles++;
            size_t slash = rel.rfind('/');
            std::string base = slash == std::string::npos ? rel : rel.substr(slash + 1);
            std::string flat = std::string(kFluxPackDir) + "/" + base;
            if (dest != flat) { unlink(flat.c_str()); link(dest.c_str(), flat.c_str()); }
        }
        if ((files % 2000) == 0) LOGI("fluxrec: pack extract progress files=%zu bundles=%zu failed=%zu", files, bundles, failed);
    }
    close(fd);
    LOGI("fluxrec: pack extracted apk=%s files=%zu bundles=%zu failed=%zu", apk.c_str(), files - base_files, bundles - base_bundles, failed);
    return failed;
}

static void fluxrec_extract_pack() {
    if (access(kFluxPackDone, F_OK) == 0) { LOGI("fluxrec: pack already extracted"); return; }
    Dl_info self{};
    std::string dir;
    if (dladdr(reinterpret_cast<void *>(&fluxrec_extract_pack), &self) && self.dli_fname) {
        std::string p(self.dli_fname);
        size_t libpos = p.find("/lib/");
        if (libpos != std::string::npos) dir = p.substr(0, libpos);
    }
    if (dir.empty()) { LOGE("fluxrec: pack dir unknown"); return; }
    std::vector<std::string> apks;
    DIR *dp = opendir(dir.c_str());
    if (dp) {
        struct dirent *de;
        while ((de = readdir(dp)) != nullptr) {
            std::string fn(de->d_name);
            if (fn.size() > 4 && fn.compare(fn.size() - 4, 4, ".apk") == 0) apks.push_back(fn);
        }
        closedir(dp);
    }
    if (apks.empty()) apks.push_back("base.apk");
    std::sort(apks.begin(), apks.end());
    size_t files = 0, bundles = 0, failed = 0;
    LOGI("fluxrec: pack extract begin dir=%s apks=%zu", dir.c_str(), apks.size());
    for (const auto &fn : apks) {
        std::string apk = dir + "/" + fn;
        failed += flux_extract_zip_apk(apk, files, bundles);
    }
    if (files > 0 && failed == 0) flux_write_small(kFluxPackDone, "ok\n", 3);
    LOGI("fluxrec: pack extract done files=%zu bundles=%zu failed=%zu", files, bundles, failed);
}

static void *pack_worker(void *) {
    fluxrec_extract_pack();
    return nullptr;
}

void *bootstrap(void *) {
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
            struct timespec req{2, 0};
            struct timespec rem{0, 0};
            while (nanosleep(&req, &rem) == -1 && errno == EINTR) req = rem;
            continue;
        }
        if (attached && install_hooks()) {
            fluxrec_install_crash_handler();
            fluxrec_dump_method_map();
            LOGI("Flux Rec mobile hooks active");
            return nullptr;
        }
        sleep(1);
    }
    LOGE("Flux Rec mobile hooks could not be installed");
    return nullptr;
}
}  // namespace

__attribute__((constructor)) static void fluxrec_mobile_start() {
    pthread_t thread;
    if (pthread_create(&thread, nullptr, bootstrap, nullptr) == 0) pthread_detach(thread);
    pthread_t pack_thread;
    if (pthread_create(&pack_thread, nullptr, pack_worker, nullptr) == 0) pthread_detach(pack_thread);
}
