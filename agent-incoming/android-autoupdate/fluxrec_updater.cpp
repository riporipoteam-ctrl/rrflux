// Flux Rec Android in-game auto-updater (budget206+).
//
// Runs on a detached native thread at process start, in parallel with the
// runtime hook bootstrap:
//   1. GET the version manifest (https, cached, ~600 B).
//   2. PatchAvailable  -> download the small hook patch (raw .so) into
//      filesDir/fluxrec-patch/libfluxrec_patch-<version>.so, SHA-256 verify.
//      The loader stub in fluxrec_runtime.cpp loads the newest staged .so on
//      the NEXT launch. No reinstall, no prompt, login/data untouched.
//   3. ApkAvailable / MandatoryApk -> open the APK download URL in the
//      browser (one tap install; same signing key + higher versionCode is an
//      in-place upgrade and keeps all data). Prompted once per version unless
//      the manifest's minSupportedVersion forces an update.
//   4. Any failure (offline, bad JSON, hash mismatch) -> log and play the
//      installed version. An update check must never strand the player.
#if defined(__ANDROID__)

#include <android/log.h>
#include <jni.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include <cstdio>
#include <string>

#include "fluxrec_updater_jni.h"
#include "fluxrec_version.h"

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "FLUXREC-UPD", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "FLUXREC-UPD", __VA_ARGS__)

#ifndef FLUXREC_ANDROID_VERSION
#define FLUXREC_ANDROID_VERSION "1.1.92"
#endif
#ifndef FLUXREC_VERSION_MANIFEST_URL
#define FLUXREC_VERSION_MANIFEST_URL "https://ns.ripo-ripoteam.workers.dev/android-version.json"
#endif
#ifndef FLUXREC_VERSION_MANIFEST_FALLBACK
#define FLUXREC_VERSION_MANIFEST_FALLBACK \
    "https://raw.githubusercontent.com/riporipoteam-ctrl/rrflux/main/android-version.json"
#endif

namespace {

const char *skip_ws(const char *p, const char *end) {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) ++p;
    return p;
}

// Minimal extraction for our own flat manifest (no JSON library in the hook).
std::string json_str(const std::string &json, const char *key) {
    std::string pattern = std::string("\"") + key + "\"";
    size_t at = json.find(pattern);
    if (at == std::string::npos) return std::string();
    size_t colon = json.find(':', at + pattern.size());
    if (colon == std::string::npos) return std::string();
    size_t start = json.find('"', colon + 1);
    if (start == std::string::npos) return std::string();
    std::string out;
    for (size_t i = start + 1; i < json.size(); ++i) {
        char ch = json[i];
        if (ch == '\\' && i + 1 < json.size()) {
            out.push_back(json[++i]);
            continue;
        }
        if (ch == '"') break;
        out.push_back(ch);
    }
    return out;
}

bool json_bool(const std::string &json, const char *key) {
    std::string pattern = std::string("\"") + key + "\"";
    size_t at = json.find(pattern);
    if (at == std::string::npos) return false;
    size_t colon = json.find(':', at + pattern.size());
    if (colon == std::string::npos) return false;
    const char *begin = json.c_str() + colon + 1;
    const char *end = json.c_str() + json.size();
    const char *value = skip_ws(begin, end);
    return end - value >= 4 && strncmp(value, "true", 4) == 0;
}

bool read_small_file(const std::string &path, std::string *out) {
    FILE *f = fopen(path.c_str(), "rb");
    if (!f) return false;
    char buf[256];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    if (n == 0) return false;
    buf[n] = 0;
    *out = buf;
    return true;
}

void write_small_file(const std::string &path, const std::string &text) {
    FILE *f = fopen(path.c_str(), "wb");
    if (!f) return;
    fwrite(text.data(), 1, text.size(), f);
    fclose(f);
}

void make_dirs(const std::string &path) {
    std::string current;
    for (size_t i = 0; i < path.size(); ++i) {
        current.push_back(path[i]);
        if (path[i] == '/' || i + 1 == path.size()) {
            if (!current.empty() && current != "/") mkdir(current.c_str(), 0755);
        }
    }
}

bool fetch_manifest(JavaVM *vm, std::string *out) {
    if (fluxrec_http_get(vm, FLUXREC_VERSION_MANIFEST_URL, out)) return true;
    LOGI("primary manifest failed, trying fallback");
    return fluxrec_http_get(vm, FLUXREC_VERSION_MANIFEST_FALLBACK, out);
}

void *updater_thread(void *vm_ptr) {
    JavaVM *vm = static_cast<JavaVM *>(vm_ptr);
    JNIEnv *env = nullptr;
    if (vm->AttachCurrentThread(&env, nullptr) != JNI_OK) return nullptr;

    std::string manifest;
    if (!fetch_manifest(vm, &manifest)) {
        LOGE("update check failed, launching installed %s", FLUXREC_ANDROID_VERSION);
        vm->DetachCurrentThread();
        return nullptr;
    }
    std::string latest = json_str(manifest, "version");
    std::string min_supported = json_str(manifest, "minSupportedVersion");
    bool patch_covers = json_bool(manifest, "patchCoversGap");
    auto decision = fluxrec::decide(FLUXREC_ANDROID_VERSION, latest,
                                    min_supported.empty() ? latest : min_supported,
                                    patch_covers);
    LOGI("installed=%s latest=%s min=%s patchCoversGap=%d decision=%d",
         FLUXREC_ANDROID_VERSION, latest.c_str(), min_supported.c_str(),
         patch_covers ? 1 : 0, static_cast<int>(decision));

    switch (decision) {
        case fluxrec::UpdateDecision::PatchAvailable: {
            std::string dir = fluxrec_files_dir(vm);
            if (dir.empty()) {
                LOGE("no files dir; cannot stage patch");
                break;
            }
            std::string patch_url = json_str(manifest, "patchUrl");
            std::string patch_sha = json_str(manifest, "patchSha256");
            if (patch_url.empty()) {
                LOGI("manifest has no patchUrl; skipping patch stage");
                break;
            }
            std::string patch_dir = dir + "/fluxrec-patch";
            make_dirs(patch_dir);
            std::string dest = patch_dir + "/libfluxrec_patch-" + latest + ".so";
            if (fluxrec_download_verified(vm, patch_url, patch_sha, dest)) {
                LOGI("patch %s staged at %s, applies next launch", latest.c_str(), dest.c_str());
            } else {
                LOGE("patch %s download/verify failed; keeping installed version", latest.c_str());
            }
            break;
        }
        case fluxrec::UpdateDecision::ApkAvailable:
        case fluxrec::UpdateDecision::MandatoryApk: {
            bool mandatory = decision == fluxrec::UpdateDecision::MandatoryApk;
            std::string dir = fluxrec_files_dir(vm);
            std::string patch_dir = dir.empty() ? std::string() : dir + "/fluxrec-patch";
            std::string prompt_file = patch_dir.empty() ? std::string() : patch_dir + "/.apk-prompt";
            std::string prompted;
            if (!mandatory && !prompt_file.empty() && read_small_file(prompt_file, &prompted) &&
                prompted == latest) {
                LOGI("apk update %s already prompted", latest.c_str());
                break;
            }
            std::string apk_url = json_str(manifest, "apkUrl");
            if (apk_url.empty()) {
                LOGE("apk update %s has no apkUrl", latest.c_str());
                break;
            }
            if (!prompt_file.empty()) {
                make_dirs(patch_dir);
                write_small_file(prompt_file, latest);
            }
            LOGI("opening apk update %s in browser (mandatory=%d)", latest.c_str(), mandatory ? 1 : 0);
            fluxrec_open_url(vm, apk_url);
            break;
        }
        default:
            break;  // UpToDate / CheckFailed: play installed version.
    }
    vm->DetachCurrentThread();
    return nullptr;
}

}  // namespace

extern "C" void fluxrec_updater_start(JavaVM *vm) {
    if (!vm) return;
    pthread_t thread;
    if (pthread_create(&thread, nullptr, updater_thread, vm) == 0) pthread_detach(thread);
}

#endif  // __ANDROID__
