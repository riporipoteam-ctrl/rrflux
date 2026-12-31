#!/usr/bin/env python3
"""Wire the Android auto-updater into a checked-out agent/android-phone-patch tree.

Usage: python3 android_updater_prepare.py <version>

Run from the repo root after `git fetch origin main`. Copies the updater
sources from main's agent-incoming/android-autoupdate/ into
mobile/runtime/common/ and installs the staged-patch loader + updater start
into fluxrec_runtime.cpp (idempotent: removes any previous copy first).
"""
import pathlib
import re
import subprocess
import sys

version = sys.argv[1] if len(sys.argv) > 1 else "1.1.92"
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    raise SystemExit("invalid version: " + version)

common = pathlib.Path("mobile/runtime/common")
common.mkdir(parents=True, exist_ok=True)
for name in (
    "fluxrec_version.h",
    "fluxrec_updater_jni.h",
    "fluxrec_updater_jni.cpp",
    "fluxrec_updater.cpp",
):
    data = subprocess.check_output(
        ["git", "show", f"origin/main:agent-incoming/android-autoupdate/{name}"]
    )
    (common / name).write_bytes(data)

runtime_path = common / "fluxrec_runtime.cpp"
runtime = runtime_path.read_text()

# Remove any earlier injected call line(s) and hook block.
runtime = re.sub(
    r"\n if ?\(?fluxrec_try_staged_patch\(\)\) return; fluxrec_start_updater\(\);",
    "",
    runtime,
)
runtime = runtime.replace(
    "\n if (fluxrec_try_staged_patch()) { fluxrec_start_updater(); return; }"
    " fluxrec_start_updater();",
    "",
)
begin = "// FLUXREC_AUTOUPDATE_HOOK_BEGIN"
end = "// FLUXREC_AUTOUPDATE_HOOK_END"
if begin in runtime and end in runtime:
    a = runtime.index(begin)
    b = runtime.index(end) + len(end)
    runtime = runtime[:a] + runtime[b:]

hook = r'''// FLUXREC_AUTOUPDATE_HOOK_BEGIN
#include <jni.h>
#include <android/log.h>
#include <android/dlext.h>
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#ifndef MFD_CLOEXEC
#define MFD_CLOEXEC 0x0001U
#endif
extern "C" void fluxrec_updater_start(JavaVM *vm);
static std::string fluxrec_loaded_patch_path;
static int fluxrec_patch_version_cmp(const std::string &a, const std::string &b) {
    size_t i = 0, j = 0;
    for (int part = 0; part < 3; ++part) {
        int av = 0, bv = 0;
        while (i < a.size() && a[i] >= '0' && a[i] <= '9') { av = av * 10 + (a[i] - '0'); ++i; }
        while (j < b.size() && b[j] >= '0' && b[j] <= '9') { bv = bv * 10 + (b[j] - '0'); ++j; }
        if (av != bv) return av < bv ? -1 : 1;
        if (i < a.size() && a[i] == '.') ++i;
        if (j < b.size() && b[j] == '.') ++j;
    }
    return 0;
}
static std::string fluxrec_patch_newest(std::string *out_ver) {
    const char *dir = "/data/data/com.AgainstGravity.RecRoom/files/fluxrec-patch";
    DIR *d = opendir(dir);
    if (!d) return std::string();
    std::string best, best_ver;
    struct dirent *en;
    while ((en = readdir(d)) != nullptr) {
        std::string n(en->d_name);
        const std::string prefix = "libfluxrec_patch-";
        const std::string suffix = ".so";
        if (n.size() <= prefix.size() + suffix.size()) continue;
        if (n.compare(0, prefix.size(), prefix) != 0) continue;
        if (n.compare(n.size() - suffix.size(), suffix.size(), suffix) != 0) continue;
        std::string ver = n.substr(prefix.size(), n.size() - prefix.size() - suffix.size());
        if (best.empty() || fluxrec_patch_version_cmp(ver, best_ver) > 0) {
            best = std::string(dir) + "/" + n;
            best_ver = ver;
        }
    }
    closedir(d);
    if (out_ver) *out_ver = best_ver;
    return best;
}
static int fluxrec_patch_attempts(const std::string &path) {
    FILE *f = fopen((path + ".attempts").c_str(), "r");
    int n = 0;
    if (f) { if (fscanf(f, "%d", &n) != 1) n = 0; fclose(f); }
    return n;
}
static void fluxrec_patch_set_attempts(const std::string &path, int n) {
    FILE *f = fopen((path + ".attempts").c_str(), "w");
    if (f) { fprintf(f, "%d\n", n); fclose(f); }
}
static bool fluxrec_patch_file_exists(const std::string &path) {
    struct stat st{};
    return stat(path.c_str(), &st) == 0;
}
extern "C" void fluxrec_patch_mark_ok() {
    if (fluxrec_loaded_patch_path.empty()) return;
    FILE *f = fopen((fluxrec_loaded_patch_path + ".ok").c_str(), "w");
    if (f) { fputs("ok\n", f); fclose(f); }
    fluxrec_patch_set_attempts(fluxrec_loaded_patch_path, 0);
    __android_log_print(ANDROID_LOG_INFO, "FLUXREC", "fluxrec: staged patch marked ok");
}
static bool fluxrec_try_staged_patch() {
    if (getenv("FLUXREC_PATCH_LOADED")) {
        const char *p = getenv("FLUXREC_PATCH_PATH");
        if (p) fluxrec_loaded_patch_path = p;
        return false;
    }
    std::string staged_ver;
    std::string path = fluxrec_patch_newest(&staged_ver);
    if (path.empty()) return false;
#ifndef FLUXREC_ANDROID_VERSION
#define FLUXREC_ANDROID_VERSION "0.0.0"
#endif
    __android_log_print(ANDROID_LOG_INFO, "FLUXREC",
                        "fluxrec: embedded hook %s, staged patch %s",
                        FLUXREC_ANDROID_VERSION, staged_ver.c_str());
    if (fluxrec_patch_version_cmp(staged_ver, FLUXREC_ANDROID_VERSION) <= 0) {
        __android_log_print(ANDROID_LOG_INFO, "FLUXREC",
                            "fluxrec: staged patch not newer than embedded, ignoring it");
        return false;
    }
    bool ok = fluxrec_patch_file_exists(path + ".ok");
    if (!ok) {
        int attempts = fluxrec_patch_attempts(path);
        if (attempts >= 2) {
            __android_log_print(ANDROID_LOG_ERROR, "FLUXREC",
                                "fluxrec: staged patch failed twice, skipping %s", path.c_str());
            return false;
        }
        fluxrec_patch_set_attempts(path, attempts + 1);
    }
    int fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    struct stat st{};
    if (fstat(fd, &st) != 0 || st.st_size <= 0) { close(fd); return false; }
    int mem = static_cast<int>(syscall(__NR_memfd_create, "fluxrec_patch", MFD_CLOEXEC));
    if (mem < 0) { close(fd); return false; }
    bool copied = true;
    char buf[65536];
    ssize_t r;
    while ((r = read(fd, buf, sizeof(buf))) > 0) {
        ssize_t off = 0;
        while (off < r) {
            ssize_t w = write(mem, buf + off, static_cast<size_t>(r - off));
            if (w <= 0) { copied = false; break; }
            off += w;
        }
        if (!copied) break;
    }
    if (r < 0) copied = false;
    close(fd);
    if (!copied) { close(mem); return false; }
    lseek(mem, 0, SEEK_SET);
    fluxrec_loaded_patch_path = path;
    setenv("FLUXREC_PATCH_PATH", path.c_str(), 1);
    setenv("FLUXREC_PATCH_LOADED", "1", 1);
    android_dlextinfo info;
    memset(&info, 0, sizeof(info));
    info.flags = ANDROID_DLEXT_USE_LIBRARY_FD;
    info.library_fd = mem;
    void *h = android_dlopen_ext(path.c_str(), RTLD_NOW, &info);
    close(mem);
    if (!h) {
        __android_log_print(ANDROID_LOG_ERROR, "FLUXREC",
                            "fluxrec: staged patch dlopen failed: %s", dlerror());
        unsetenv("FLUXREC_PATCH_LOADED");
        fluxrec_loaded_patch_path.clear();
        return false;
    }
    __android_log_print(ANDROID_LOG_INFO, "FLUXREC", "fluxrec: staged patch loaded %s", path.c_str());
    return true;
}
static void *fluxrec_vm_thread(void *) {
    for (int i = 0; i < 120; ++i) {
        void *h = dlopen("libart.so", RTLD_NOW);
        if (h) {
            typedef int (*Fn)(void **, int, int *);
            Fn fn = reinterpret_cast<Fn>(dlsym(h, "JNI_GetCreatedJavaVMs"));
            void *vm = nullptr;
            int n = 0;
            if (fn && fn(&vm, 1, &n) == 0 && vm) {
                fluxrec_updater_start(static_cast<JavaVM *>(vm));
                return nullptr;
            }
        }
        sleep(1);
    }
    return nullptr;
}
static void fluxrec_start_updater() {
    if (getenv("FLUXREC_UPDATER_STARTED")) return;
    setenv("FLUXREC_UPDATER_STARTED", "1", 1);
    pthread_t t;
    if (pthread_create(&t, nullptr, fluxrec_vm_thread, nullptr) == 0) pthread_detach(t);
}
// FLUXREC_AUTOUPDATE_HOOK_END
'''

anchor = "#include <string>"
if anchor not in runtime:
    raise SystemExit("runtime anchor '#include <string>' missing")
runtime = runtime.replace(anchor, anchor + "\n" + hook, 1)

constructor = re.search(r"(void fluxrec_mobile_start\(\) \{)", runtime)
if not constructor:
    raise SystemExit("fluxrec_mobile_start constructor missing")
runtime = (
    runtime[: constructor.end()]
    + "\n if (fluxrec_try_staged_patch()) { fluxrec_start_updater(); return; }"
    " fluxrec_start_updater();"
    + runtime[constructor.end() :]
)
runtime_path.write_text(runtime)

cmake_path = pathlib.Path("mobile/runtime/android/CMakeLists.txt")
cmake = cmake_path.read_text()
if "../common/fluxrec_updater.cpp" not in cmake:
    cmake = cmake.replace(
        "../common/fluxrec_runtime.cpp",
        "../common/fluxrec_runtime.cpp ../common/fluxrec_updater.cpp ../common/fluxrec_updater_jni.cpp",
        1,
    )
cmake = re.sub(
    r"\nadd_compile_definitions\(FLUXREC_ANDROID_VERSION=.*\)\n?",
    "\n",
    cmake,
)
cmake += (
    '\nadd_compile_definitions(FLUXREC_ANDROID_VERSION="'
    + version
    + '" FLUXREC_VERSION_MANIFEST_URL="https://ns.ripo-ripoteam.workers.dev/android-version.json")\n'
)
cmake_path.write_text(cmake)
print("android updater prepared for", version)
