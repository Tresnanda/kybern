// JNI surface of the realm core for `KuiNative` (Kotlin). Text crosses as UTF-8 byte arrays, never as modified UTF-8
// (`NewStringUTF` would reject an emoji the block wrote).
#include <jni.h>
#include <stdint.h>
#include <stdlib.h>

#include "kui_sandbox.h"

#define REALM(ptr) ((kui_realm *)(intptr_t)(ptr))

JNIEXPORT jlong JNICALL Java_expo_modules_kybernuisandbox_KuiNative_nativeCreate(JNIEnv *env, jobject thiz, jlong memory, jlong stack) {
  (void)env;
  (void)thiz;
  return (jlong)(intptr_t)kui_realm_new((size_t)memory, (size_t)stack);
}

/** [status byte, UTF-8 text...]. */
JNIEXPORT jbyteArray JNICALL Java_expo_modules_kybernuisandbox_KuiNative_nativeEval(JNIEnv *env, jobject thiz, jlong ptr, jbyteArray code, jdouble budget) {
  (void)thiz;
  jsize len = (*env)->GetArrayLength(env, code);
  char *source = malloc((size_t)len + 1);
  char *out = NULL;
  size_t out_len = 0;
  int status;
  if (!source) {
    status = KUI_MEMORY;
  } else {
    (*env)->GetByteArrayRegion(env, code, 0, len, (jbyte *)source);
    source[len] = 0;
    status = kui_realm_eval(REALM(ptr), source, (size_t)len, budget, &out, &out_len);
    free(source);
  }
  jbyteArray result = (*env)->NewByteArray(env, (jsize)(out_len + 1));
  if (result) {
    jbyte head = (jbyte)status;
    (*env)->SetByteArrayRegion(env, result, 0, 1, &head);
    if (out_len) (*env)->SetByteArrayRegion(env, result, 1, (jsize)out_len, (const jbyte *)out);
  }
  kui_string_free(out);
  return result;
}

JNIEXPORT void JNICALL Java_expo_modules_kybernuisandbox_KuiNative_nativeCancel(JNIEnv *env, jobject thiz, jlong ptr) {
  (void)env;
  (void)thiz;
  kui_realm_cancel(REALM(ptr));
}

JNIEXPORT jlongArray JNICALL Java_expo_modules_kybernuisandbox_KuiNative_nativeMemory(JNIEnv *env, jobject thiz, jlong ptr) {
  (void)thiz;
  jlong values[2] = {(jlong)kui_realm_memory(REALM(ptr)), (jlong)kui_realm_peak(REALM(ptr))};
  jlongArray result = (*env)->NewLongArray(env, 2);
  if (result) (*env)->SetLongArrayRegion(env, result, 0, 2, values);
  return result;
}

JNIEXPORT void JNICALL Java_expo_modules_kybernuisandbox_KuiNative_nativeFree(JNIEnv *env, jobject thiz, jlong ptr) {
  (void)env;
  (void)thiz;
  kui_realm_free(REALM(ptr));
}

JNIEXPORT jstring JNICALL Java_expo_modules_kybernuisandbox_KuiNative_nativeEngine(JNIEnv *env, jobject thiz) {
  (void)thiz;
  return (*env)->NewStringUTF(env, kui_engine());
}
