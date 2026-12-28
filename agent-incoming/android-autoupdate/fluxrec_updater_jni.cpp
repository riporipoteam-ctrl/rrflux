// JNI bridge for the Flux Rec Android in-game updater.
//
// Runs on a native thread spawned by libfluxrec_mobile.so. The app's own
// classes cannot be found with FindClass on such a thread (it uses the boot
// class loader), so the Application object is obtained through
// android.app.ActivityThread.currentApplication() and all work happens on
// that Context. No Activity, FileProvider or injected Java code is required.
#if defined(__ANDROID__)

#include <android/log.h>
#include <jni.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cstdio>
#include <string>

#include "fluxrec_updater_jni.h"

#define ULOG(...) __android_log_print(ANDROID_LOG_INFO, "FluxRecUpdater", __VA_ARGS__)
#define UERR(...) __android_log_print(ANDROID_LOG_ERROR, "FluxRecUpdater", __VA_ARGS__)

namespace {

JNIEnv *attach_env(JavaVM *vm) {
    if (!vm) return nullptr;
    JNIEnv *env = nullptr;
    if (vm->AttachCurrentThread(&env, nullptr) != JNI_OK) return nullptr;
    return env;
}

void clear(JNIEnv *env) {
    if (env && env->ExceptionCheck()) env->ExceptionClear();
}

std::string jstr(JNIEnv *env, jstring value) {
    if (!env || !value) return std::string();
    const char *raw = env->GetStringUTFChars(value, nullptr);
    std::string out = raw ? raw : "";
    if (raw) env->ReleaseStringUTFChars(value, raw);
    return out;
}

// android.app.ActivityThread.currentApplication() is the only stable way to
// reach the Application from a JNI thread attached outside Java.
jobject application(JNIEnv *env) {
    jclass at = env->FindClass("android/app/ActivityThread");
    if (!at) {
        clear(env);
        return nullptr;
    }
    jmethodID current = env->GetStaticMethodID(at, "currentApplication", "()Landroid/app/Application;");
    if (!current) {
        clear(env);
        return nullptr;
    }
    jobject app = env->CallStaticObjectMethod(at, current);
    if (env->ExceptionCheck()) {
        clear(env);
        return nullptr;
    }
    return app;
}

jobject open_connection(JNIEnv *env, const std::string &url, int connect_timeout_ms, int read_timeout_ms) {
    jclass url_class = env->FindClass("java/net/URL");
    if (!url_class) {
        clear(env);
        return nullptr;
    }
    jmethodID ctor = env->GetMethodID(url_class, "<init>", "(Ljava/lang/String;)V");
    if (!ctor) {
        clear(env);
        return nullptr;
    }
    jstring jurl = env->NewStringUTF(url.c_str());
    jobject parsed = env->NewObject(url_class, ctor, jurl);
    if (!parsed || env->ExceptionCheck()) {
        clear(env);
        return nullptr;
    }
    jmethodID open = env->GetMethodID(url_class, "openConnection", "()Ljava/net/URLConnection;");
    if (!open) {
        clear(env);
        return nullptr;
    }
    jobject conn = env->CallObjectMethod(parsed, open);
    if (!conn || env->ExceptionCheck()) {
        clear(env);
        return nullptr;
    }
    jclass conn_class = env->GetObjectClass(conn);
    jmethodID set_connect = env->GetMethodID(conn_class, "setConnectTimeout", "(I)V");
    jmethodID set_read = env->GetMethodID(conn_class, "setReadTimeout", "(I)V");
    if (set_connect) env->CallVoidMethod(conn, set_connect, connect_timeout_ms);
    if (set_read) env->CallVoidMethod(conn, set_read, read_timeout_ms);
    clear(env);
    return conn;
}

jobject open_input(JNIEnv *env, jobject conn) {
    if (!conn) return nullptr;
    jclass conn_class = env->GetObjectClass(conn);
    jmethodID get_in = env->GetMethodID(conn_class, "getInputStream", "()Ljava/io/InputStream;");
    if (!get_in) {
        clear(env);
        return nullptr;
    }
    jobject in = env->CallObjectMethod(conn, get_in);
    if (!in || env->ExceptionCheck()) {
        clear(env);
        return nullptr;
    }
    return in;
}

}  // namespace

bool fluxrec_http_get(JavaVM *vm, const std::string &url, std::string *out) {
    if (!out) return false;
    out->clear();
    JNIEnv *env = attach_env(vm);
    if (!env) return false;
    jobject conn = open_connection(env, url, 8000, 12000);
    if (!conn) return false;
    jobject in = open_input(env, conn);
    if (!in) return false;

    jclass in_class = env->GetObjectClass(in);
    jmethodID read = env->GetMethodID(in_class, "read", "([B)I");
    jbyteArray buf = env->NewByteArray(8192);
    if (!read || !buf) {
        clear(env);
        return false;
    }
    bool ok = true;
    for (;;) {
        jint n = env->CallIntMethod(in, read, buf);
        if (env->ExceptionCheck()) {
            clear(env);
            ok = false;
            break;
        }
        if (n < 0) break;
        if (n == 0) continue;
        jbyte *bytes = env->GetByteArrayElements(buf, nullptr);
        if (bytes) {
            out->append(reinterpret_cast<const char *>(bytes), static_cast<size_t>(n));
            env->ReleaseByteArrayElements(buf, bytes, JNI_ABORT);
        }
        if (out->size() > 256 * 1024) break;
    }
    env->CallVoidMethod(in, env->GetMethodID(in_class, "close", "()V"));
    clear(env);
    return ok && !out->empty();
}

bool fluxrec_download_verified(JavaVM *vm, const std::string &url,
                               const std::string &sha256, const std::string &dest) {
    if (url.empty() || dest.empty()) return false;
    size_t slash = dest.rfind('/');
    if (slash != std::string::npos) mkdir(dest.substr(0, slash).c_str(), 0755);

    JNIEnv *env = attach_env(vm);
    if (!env) return false;
    jobject conn = open_connection(env, url, 15000, 120000);
    if (!conn) {
        UERR("download connect failed");
        return false;
    }
    jobject in = open_input(env, conn);
    if (!in) {
        UERR("download open failed (HTTP error or offline)");
        return false;
    }

    jclass md_class = env->FindClass("java/security/MessageDigest");
    if (!md_class) {
        clear(env);
        return false;
    }
    jmethodID get_instance = env->GetStaticMethodID(
        md_class, "getInstance", "(Ljava/lang/String;)Ljava/security/MessageDigest;");
    if (!get_instance) {
        clear(env);
        return false;
    }
    jobject digest = env->CallStaticObjectMethod(md_class, get_instance, env->NewStringUTF("SHA-256"));
    if (!digest || env->ExceptionCheck()) {
        clear(env);
        return false;
    }
    jclass digest_class = env->GetObjectClass(digest);
    jmethodID update = env->GetMethodID(digest_class, "update", "([BII)V");
    jmethodID digest_bytes = env->GetMethodID(digest_class, "digest", "()[B");

    std::string part = dest + ".part";
    FILE *fp = fopen(part.c_str(), "wb");
    if (!fp) {
        UERR("cannot write %s errno=%d", part.c_str(), errno);
        return false;
    }

    jclass in_class = env->GetObjectClass(in);
    jmethodID read = env->GetMethodID(in_class, "read", "([B)I");
    jbyteArray buf = env->NewByteArray(65536);
    bool ok = read && buf && update && digest_bytes;
    unsigned long long total = 0;
    while (ok) {
        jint n = env->CallIntMethod(in, read, buf);
        if (env->ExceptionCheck()) {
            clear(env);
            ok = false;
            break;
        }
        if (n < 0) break;
        if (n == 0) continue;
        env->CallVoidMethod(digest, update, buf, 0, n);
        if (env->ExceptionCheck()) {
            clear(env);
            ok = false;
            break;
        }
        jbyte *bytes = env->GetByteArrayElements(buf, nullptr);
        if (!bytes) {
            ok = false;
            break;
        }
        size_t written = fwrite(bytes, 1, static_cast<size_t>(n), fp);
        env->ReleaseByteArrayElements(buf, bytes, JNI_ABORT);
        if (written != static_cast<size_t>(n)) {
            ok = false;
            break;
        }
        total += static_cast<unsigned long long>(n);
    }
    fclose(fp);
    env->CallVoidMethod(in, env->GetMethodID(in_class, "close", "()V"));
    clear(env);
    if (!ok) {
        remove(part.c_str());
        UERR("download read failed");
        return false;
    }

    char actual[65] = {0};
    if (!sha256.empty()) {
        jbyteArray raw = static_cast<jbyteArray>(env->CallObjectMethod(digest, digest_bytes));
        if (!raw || env->ExceptionCheck()) {
            clear(env);
            remove(part.c_str());
            return false;
        }
        jbyte *bytes = env->GetByteArrayElements(raw, nullptr);
        if (!bytes) {
            remove(part.c_str());
            return false;
        }
        for (int i = 0; i < 32; ++i) {
            snprintf(actual + i * 2, 3, "%02x", static_cast<unsigned char>(bytes[i]));
        }
        env->ReleaseByteArrayElements(raw, bytes, JNI_ABORT);
        if (strcasecmp(actual, sha256.c_str()) != 0) {
            UERR("sha256 mismatch got=%s expected=%s", actual, sha256.c_str());
            remove(part.c_str());
            return false;
        }
    }
    if (rename(part.c_str(), dest.c_str()) != 0) {
        UERR("rename failed errno=%d", errno);
        remove(part.c_str());
        return false;
    }
    ULOG("downloaded %llu bytes to %s", total, dest.c_str());
    return true;
}

std::string fluxrec_files_dir(JavaVM *vm) {
    JNIEnv *env = attach_env(vm);
    if (!env) return std::string();
    jobject app = application(env);
    if (!app) return std::string();
    jclass cls = env->GetObjectClass(app);
    jmethodID get_files = env->GetMethodID(cls, "getFilesDir", "()Ljava/io/File;");
    if (!get_files) {
        clear(env);
        return std::string();
    }
    jobject file = env->CallObjectMethod(app, get_files);
    if (!file || env->ExceptionCheck()) {
        clear(env);
        return std::string();
    }
    jclass file_class = env->GetObjectClass(file);
    jmethodID abs_path = env->GetMethodID(file_class, "getAbsolutePath", "()Ljava/lang/String;");
    if (!abs_path) {
        clear(env);
        return std::string();
    }
    jstring path = static_cast<jstring>(env->CallObjectMethod(file, abs_path));
    if (!path || env->ExceptionCheck()) {
        clear(env);
        return std::string();
    }
    std::string out = jstr(env, path);
    clear(env);
    return out;
}

void fluxrec_open_url(JavaVM *vm, const std::string &url) {
    if (url.empty()) return;
    JNIEnv *env = attach_env(vm);
    if (!env) return;
    jobject app = application(env);
    if (!app) {
        UERR("open_url: no application context");
        return;
    }
    jclass uri_class = env->FindClass("android/net/Uri");
    jclass intent_class = env->FindClass("android/content/Intent");
    if (!uri_class || !intent_class) {
        clear(env);
        return;
    }
    jmethodID parse = env->GetStaticMethodID(uri_class, "parse", "(Ljava/lang/String;)Landroid/net/Uri;");
    jmethodID ctor = env->GetMethodID(intent_class, "<init>", "(Ljava/lang/String;Landroid/net/Uri;)V");
    jmethodID add_flags = env->GetMethodID(intent_class, "addFlags", "(I)Landroid/content/Intent;");
    if (!parse || !ctor || !add_flags) {
        clear(env);
        return;
    }
    jobject uri = env->CallStaticObjectMethod(uri_class, parse, env->NewStringUTF(url.c_str()));
    if (!uri || env->ExceptionCheck()) {
        clear(env);
        return;
    }
    jobject intent = env->NewObject(intent_class, ctor, env->NewStringUTF("android.intent.action.VIEW"), uri);
    if (!intent || env->ExceptionCheck()) {
        clear(env);
        return;
    }
    env->CallObjectMethod(intent, add_flags, 0x10000000);  // FLAG_ACTIVITY_NEW_TASK
    jclass app_class = env->GetObjectClass(app);
    jmethodID start = env->GetMethodID(app_class, "startActivity", "(Landroid/content/Intent;)V");
    if (start) env->CallVoidMethod(app, start, intent);
    clear(env);
    ULOG("opened update url in browser");
}

#endif  // __ANDROID__
