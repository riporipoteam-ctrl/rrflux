#include <jni.h>
#include <stdint.h>

extern int __android_log_print(int prio, const char *tag, const char *fmt, ...) __attribute__((weak));

__attribute__((visibility("default"))) int64_t ExecuteProgram(const char *prog, const void *a, const void *b, const void *c) {
    if (__android_log_print) {
        __android_log_print(4, "PairIPStub", "ExecuteProgram(prog=%p str=%s a=%p b=%p c=%p)",
                            (const void *)prog, prog ? prog : "(null)", a, b, c);
    }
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
