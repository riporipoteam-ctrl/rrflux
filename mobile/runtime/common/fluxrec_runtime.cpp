#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#include <algorithm>
#include <string>
#include <string_view>
#include <vector>

#if defined(__ANDROID__)
#include <android/log.h>
#include <sys/mman.h>
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "FLUXREC", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "FLUXREC", __VA_ARGS__)
#define IL2CPP_LIBRARY "libil2cpp.so"

static bool is_pcrel_insn(uint32_t ins) {
    if ((ins & 0x7c000000u) == 0x14000000u) return true;  // B / BL
    if ((ins & 0xff000010u) == 0x54000000u) return true;  // B.cond
    if ((ins & 0x7f000000u) == 0x34000000u) return true;  // CBZ / CBNZ
    if ((ins & 0x7f000000u) == 0x36000000u) return true;  // TBZ / TBNZ
    if ((ins & 0x9f000000u) == 0x10000000u) return true;  // ADR
    if ((ins & 0x9f000000u) == 0x90000000u) return true;  // ADRP
    if ((ins & 0xbf000000u) == 0x18000000u) return true;  // LDR literal
    if ((ins & 0x3f000000u) == 0x1c000000u) return true;  // LDR literal (FP/SIMD)
    if ((ins & 0xff000000u) == 0x98000000u) return true;  // LDRSW literal
    return false;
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
    LOGI("hook: target=%p module=%s base=%p words=%08x %08x %08x %08x", target,
         info.dli_fname ? info.dli_fname : "?", info.dli_fbase,
         words[0], words[1], words[2], words[3]);
    for (int i = 0; i < 4; ++i) {
        if (is_pcrel_insn(words[i])) {
            LOGE("hook: pc-relative instruction %d (%08x), not patching %p", i, words[i], target);
            return false;
        }
    }
    const size_t page = static_cast<size_t>(sysconf(_SC_PAGESIZE));
    void *mem = mmap(nullptr, page, PROT_READ | PROT_WRITE | PROT_EXEC,
                     MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (mem == MAP_FAILED) {
        LOGE("hook: mmap failed");
        return false;
    }
    uint32_t *tramp = static_cast<uint32_t *>(mem);
    memcpy(tramp, words, sizeof(words));
    tramp[4] = 0x58000051u;  // ldr x17, #8
    tramp[5] = 0xd61f0220u;  // br x17
    uint64_t back = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(target) + sizeof(words));
    memcpy(&tramp[6], &back, sizeof(back));
    __builtin___clear_cache(reinterpret_cast<char *>(tramp), reinterpret_cast<char *>(tramp) + 32);

    const uintptr_t page_start = reinterpret_cast<uintptr_t>(target) & ~(page - 1);
    const size_t span = ((reinterpret_cast<uintptr_t>(target) + 16) - page_start + page - 1) & ~(page - 1);
    if (mprotect(reinterpret_cast<void *>(page_start), span, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
        LOGE("hook: mprotect failed for %p", target);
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
    void *address = *reinterpret_cast<void *const *>(method);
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

using HttpSend = void *(*)(void *);
HttpSend original_http_send;
void *uri_field;
const void *uri_to_string;
const void *uri_ctor;
void *uri_class;

void *hook_http_send(void *request) {
    if (request && uri_field && uri_to_string && uri_ctor && uri_class) {
        void *uri = nullptr;
        api.field_get_value(request, uri_field, &uri);
        if (uri) {
            void *exception = nullptr;
            void *text = api.runtime_invoke(uri_to_string, uri, nullptr, &exception);
            std::string url = exception ? std::string() : read_ascii_uri(text);
            if (use_configured_name_server(url)) {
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
                    LOGI("redirected name server to %s", FLUXREC_SERVER_HOST);
                } else {
                    LOGE("failed to construct redirected System.Uri");
                }
            }
        }
    }
    return original_http_send(request);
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

bool install_hooks() {
    auto classes = all_classes();
    if (classes.empty()) return false;

    void *http_manager = find_class(classes, "HTTPManager", "BestHTTP");
    const void *send = find_method(http_manager, "SendRequest", 1);
    if (send) {
        void *request_class = find_class(classes, "HTTPRequest", "BestHTTP");
        uri_field = find_field(request_class, nullptr, "System.Uri");
        uri_class = find_class(classes, "Uri", "System");
        uri_to_string = find_method(uri_class, "ToString", 0);
        uri_ctor = find_method(uri_class, ".ctor", 1);
    }
    const void *photon = find_photon_factory(classes);
    LOGI("fluxrec: scan classes=%zu manager=%p send=%p urifield=%p uriclass=%p tostr=%p ctor=%p photon=%p",
         classes.size(), http_manager, send, uri_field, uri_class, uri_to_string, uri_ctor, photon);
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
    return http_ok && photon_ok;
}

void *bootstrap(void *) {
    bool attached = false;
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
        if (attached && install_hooks()) {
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
 if(fluxrec_try_staged_patch()) return; fluxrec_start_updater();
 if(fluxrec_try_staged_patch()) return; fluxrec_start_updater();
 if(fluxrec_try_staged_patch()) return; fluxrec_start_updater();
 if(fluxrec_try_staged_patch()) return; fluxrec_start_updater();
    pthread_t thread;
    if (pthread_create(&thread, nullptr, bootstrap, nullptr) == 0) pthread_detach(thread);
}
