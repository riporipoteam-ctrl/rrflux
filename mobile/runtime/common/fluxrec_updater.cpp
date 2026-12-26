// Flux Rec Android in-game auto-updater (budget205+).
//
// Runs on a detached thread at process start, parallel to hook bootstrap.
// 1. GET the version manifest (small JSON, cache-busted by ETag on server).
// 2. PatchAvailable  -> download small patch bundle (hook .so + config.json)
//    to filesDir/fluxrec-patch/, verify SHA-256, apply on NEXT launch by the
//    loader stub in fluxrec_runtime.cpp (dlopen newest .so). No reinstall,
//    no prompt, toast only. This covers ~all launcher releases: server host,
//    rooms host, failover, catalog flags are hook/config, not Unity data.
// 3. ApkAvailable / MandatoryApk -> AlertDialog on the Unity activity:
//    "Flux Rec vX is ready" [Update now] [Later]. Update downloads the APK
//    (resumable, SHA-256 verified) then fires ACTION_VIEW install intent via
//    FileProvider. Android shows its own install confirmation; same signing
//    key + higher versionCode = in-place upgrade, data/login preserved.
//    Requires REQUEST_INSTALL_PACKAGES in the game manifest (gotfix205) and
//    the user granting "install unknown apps" once for Flux Rec.
// 4. Any failure (offline, bad JSON, hash mismatch) -> log + play installed
//    version. An update check must never strand the player (same rule as PC).
//
// All Java calls go through JNI reflection on UnityPlayer.currentActivity so
// no Java/Kotlin code has to be injected into the patched Unity APK.
#if defined(__ANDROID__)
#include <android/log.h>
#include <jni.h>
#include <pthread.h>
#include <string>
#include "fluxrec_version.h"

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "FLUXREC-UPD", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "FLUXREC-UPD", __VA_ARGS__)

// Baked in at build time by CI (-DFLUXREC_ANDROID_VERSION="1.1.92").
#ifndef FLUXREC_ANDROID_VERSION
#define FLUXREC_ANDROID_VERSION "1.1.90"
#endif
#ifndef FLUXREC_VERSION_MANIFEST_URL
#define FLUXREC_VERSION_MANIFEST_URL \
    "https://ns.ripo-ripoteam.workers.dev/android-version.json"
#endif

namespace {

// Minimal field extraction for our own flat manifest (no JSON lib in hook).
std::string json_str(const std::string &j, const char *key) {
    std::string pat = std::string("\"") + key + "\"";
    size_t at = j.find(pat);
    if (at == std::string::npos) return {};
    at = j.find('"', j.find(':', at) + 1);
    if (at == std::string::npos) return {};
    size_t end = j.find('"', at + 1);
    return end == std::string::npos ? std::string() : j.substr(at + 1, end - at - 1);
}
bool json_bool(const std::string &j, const char *key) {
    std::string pat = std::string("\"") + key + "\"";
    size_t at = j.find(pat);
    return at != std::string::npos &&
           j.compare(j.find(':', at) + 1, 5, " true") == 0;
}

// HTTPS GET / file download / SHA-256 / dialog / install intent are thin JNI
// wrappers (java.net.URL, MessageDigest, AlertDialog.Builder, Intent +
// FileProvider.getUriForFile). Implemented in fluxrec_updater_jni.cpp so this
// file stays the decision logic; each returns false on any Java exception.
bool http_get(JNIEnv *env, const std::string &url, std::string *out);
bool download_verified(JNIEnv *env, const std::string &url,
                       const std::string &dest_path, const std::string &sha256);
bool prompt_and_install_apk(JNIEnv *env, const std::string &version,
                            const std::string &apk_url, const std::string &sha256,
                            bool mandatory);
std::string files_dir(JNIEnv *env);

void *updater_thread(void *vm_ptr) {
    JavaVM *vm = static_cast<JavaVM *>(vm_ptr);
    JNIEnv *env = nullptr;
    if (vm->AttachCurrentThread(&env, nullptr) != JNI_OK) return nullptr;

    std::string manifest;
    if (!http_get(env, FLUXREC_VERSION_MANIFEST_URL, &manifest)) {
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
    LOGI("installed=%s latest=%s decision=%d", FLUXREC_ANDROID_VERSION,
         latest.c_str(), static_cast<int>(decision));

    switch (decision) {
        case fluxrec::UpdateDecision::PatchAvailable: {
            std::string dest = files_dir(env) + "/fluxrec-patch/patch-" + latest + ".zip";
            if (download_verified(env, json_str(manifest, "patchUrl"), dest,
                                  json_str(manifest, "patchSha256")))
                LOGI("patch %s staged, applies next launch", latest.c_str());
            break;
        }
        case fluxrec::UpdateDecision::ApkAvailable:
        case fluxrec::UpdateDecision::MandatoryApk:
            prompt_and_install_apk(env, latest, json_str(manifest, "apkUrl"),
                                   json_str(manifest, "apkSha256"),
                                   decision == fluxrec::UpdateDecision::MandatoryApk);
            break;
        default:
            break;  // UpToDate / CheckFailed: play installed version.
    }
    vm->DetachCurrentThread();
    return nullptr;
}

}  // namespace

// Called from fluxrec_mobile_start() constructor in fluxrec_runtime.cpp.
extern "C" void fluxrec_updater_start(JavaVM *vm) {
    pthread_t t;
    if (pthread_create(&t, nullptr, updater_thread, vm) == 0) pthread_detach(t);
}
#endif  // __ANDROID__
