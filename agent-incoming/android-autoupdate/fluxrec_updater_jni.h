#pragma once

#include <jni.h>

#include <string>

// Android JNI helpers used by the in-game updater. Every helper attaches to
// the JavaVM on demand and never lets a Java exception escape into the hook.
bool fluxrec_http_get(JavaVM *vm, const std::string &url, std::string *out);
bool fluxrec_download_verified(JavaVM *vm, const std::string &url,
                               const std::string &sha256, const std::string &dest);
std::string fluxrec_files_dir(JavaVM *vm);
void fluxrec_open_url(JavaVM *vm, const std::string &url);
