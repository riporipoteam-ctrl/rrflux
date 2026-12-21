#include <jni.h>
#include <stdint.h>

__attribute__((visibility("default"))) int64_t ExecuteProgram(void) {
    return 0;
}

__attribute__((visibility("default"))) jint JNI_OnLoad(JavaVM *vm, void *reserved) {
    (void)vm;
    (void)reserved;
    return JNI_VERSION_1_6;
}

__attribute__((visibility("default"))) void JNI_OnUnload(JavaVM *vm, void *reserved) {
    (void)vm;
    (void)reserved;
}
