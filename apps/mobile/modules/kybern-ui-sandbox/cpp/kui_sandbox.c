// Kybern UI block realms on QuickJS-ng (see kui_sandbox.h).

#include "kui_sandbox.h"

#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "../vendor/quickjs-ng/quickjs.h"

struct kui_realm {
  JSRuntime *rt;
  JSContext *ctx;
  /** Bytes taken from the system allocator, headers included. */
  size_t used;
  size_t peak;
  size_t limit;
  int64_t deadline_ns;
  /** Set by the interrupt handler or the allocator during the current run. */
  bool interrupted;
  bool refused;
  atomic_int cancelled;
};

// Every block carries its size in a header, so the realm counts exactly what it holds and frees.
#define HEADER 16

/** The time this thread has worked, not the time that has passed: a busy or slowed-down device must not stop good blocks. */
static int64_t now_ns(void) {
  struct timespec ts;
#ifdef CLOCK_THREAD_CPUTIME_ID
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts);
#else
  clock_gettime(CLOCK_MONOTONIC, &ts);
#endif
  return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

static void *realm_malloc(void *opaque, size_t size) {
  kui_realm *r = opaque;
  if (size == 0) size = 1;
  if (size > r->limit || r->used + size + HEADER > r->limit) {
    r->refused = true;
    return NULL;
  }
  unsigned char *block = malloc(size + HEADER);
  if (!block) {
    r->refused = true;
    return NULL;
  }
  *(size_t *)block = size;
  r->used += size + HEADER;
  if (r->used > r->peak) r->peak = r->used;
  return block + HEADER;
}

static void *realm_calloc(void *opaque, size_t count, size_t size) {
  if (size != 0 && count > SIZE_MAX / size) return NULL;
  void *ptr = realm_malloc(opaque, count * size);
  if (ptr) memset(ptr, 0, count * size);
  return ptr;
}

static void realm_free(void *opaque, void *ptr) {
  kui_realm *r = opaque;
  if (!ptr) return;
  unsigned char *block = (unsigned char *)ptr - HEADER;
  r->used -= *(size_t *)block + HEADER;
  free(block);
}

static void *realm_realloc(void *opaque, void *ptr, size_t size) {
  kui_realm *r = opaque;
  if (!ptr) return size == 0 ? NULL : realm_malloc(opaque, size);
  if (size == 0) {
    realm_free(opaque, ptr);
    return NULL;
  }
  unsigned char *block = (unsigned char *)ptr - HEADER;
  size_t old = *(size_t *)block;
  if (size > old && (size > r->limit || r->used + (size - old) > r->limit)) {
    r->refused = true;
    return NULL;
  }
  unsigned char *grown = realloc(block, size + HEADER);
  if (!grown) {
    r->refused = true;
    return NULL;
  }
  *(size_t *)grown = size;
  r->used = r->used - old + size;
  if (r->used > r->peak) r->peak = r->used;
  return grown + HEADER;
}

static size_t realm_usable_size(const void *ptr) {
  return ptr ? *(const size_t *)((const unsigned char *)ptr - HEADER) : 0;
}

static int realm_interrupt(JSContext *ctx, void *opaque) {
  (void)ctx;
  kui_realm *r = opaque;
  if (atomic_load(&r->cancelled) || now_ns() > r->deadline_ns) {
    r->interrupted = true;
    return 1;
  }
  return 0;
}

#define KUI_STR2(x) #x
#define KUI_STR(x) KUI_STR2(x)

const char *kui_engine(void) {
  return "quickjs-ng " KUI_STR(QJS_VERSION_MAJOR) "." KUI_STR(QJS_VERSION_MINOR) "." KUI_STR(QJS_VERSION_PATCH);
}

kui_realm *kui_realm_new(size_t memory_bytes, size_t stack_bytes) {
  kui_realm *r = calloc(1, sizeof(kui_realm));
  if (!r) return NULL;
  r->limit = memory_bytes;
  atomic_init(&r->cancelled, 0);
  r->deadline_ns = INT64_MAX;
  static const JSMallocFunctions functions = {realm_calloc, realm_malloc, realm_free, realm_realloc, realm_usable_size};
  r->rt = JS_NewRuntime2(&functions, r);
  if (!r->rt) {
    free(r);
    return NULL;
  }
  JS_SetMaxStackSize(r->rt, stack_bytes);
  JS_SetInterruptHandler(r->rt, realm_interrupt, r);
  // Standard JavaScript only. No typed arrays (blocks have no use for binary data), no Performance, no host modules.
  JSContext *ctx = JS_NewContextRaw(r->rt);
  if (!ctx || JS_AddIntrinsicBaseObjects(ctx) || JS_AddIntrinsicDate(ctx) || JS_AddIntrinsicEval(ctx) ||
      JS_AddIntrinsicRegExp(ctx) || JS_AddIntrinsicJSON(ctx) || JS_AddIntrinsicProxy(ctx) || JS_AddIntrinsicMapSet(ctx) ||
      JS_AddIntrinsicPromise(ctx) || JS_AddIntrinsicBigInt(ctx) || JS_AddIntrinsicWeakRef(ctx)) {
    if (ctx) JS_FreeContext(ctx);
    JS_FreeRuntime(r->rt);
    free(r);
    return NULL;
  }
  JS_AddIntrinsicRegExpCompiler(ctx);
  r->ctx = ctx;
  return r;
}

/** A malloc'd copy of a JS value's text; `fallback` when it has none. */
static char *text_of(JSContext *ctx, JSValueConst value, const char *fallback, size_t *len) {
  size_t n = 0;
  const char *s = JS_ToCStringLen(ctx, &n, value);
  if (!s) {
    JSValue pending = JS_GetException(ctx);
    JS_FreeValue(ctx, pending);
    s = fallback;
    n = strlen(fallback);
    char *copy = malloc(n + 1);
    if (copy) memcpy(copy, s, n + 1);
    *len = copy ? n : 0;
    return copy;
  }
  char *copy = malloc(n + 1);
  if (copy) {
    memcpy(copy, s, n);
    copy[n] = 0;
  }
  JS_FreeCString(ctx, s);
  *len = copy ? n : 0;
  return copy;
}

/** "Name: message" for an exception, bounded. */
static char *describe_exception(JSContext *ctx, JSValueConst error, size_t *len) {
  char buffer[600];
  if (JS_IsError(error)) {
    JSValue name = JS_GetPropertyStr(ctx, error, "name");
    JSValue message = JS_GetPropertyStr(ctx, error, "message");
    size_t nl = 0, ml = 0;
    char *n = JS_IsException(name) ? NULL : text_of(ctx, name, "Error", &nl);
    char *m = JS_IsException(message) ? NULL : text_of(ctx, message, "", &ml);
    snprintf(buffer, sizeof buffer, "%.80s: %.500s", n ? n : "Error", m ? m : "");
    free(n);
    free(m);
    JS_FreeValue(ctx, name);
    JS_FreeValue(ctx, message);
    JSValue pending = JS_GetException(ctx);
    JS_FreeValue(ctx, pending);
  } else {
    size_t tl = 0;
    char *t = text_of(ctx, error, "a value that is not an error", &tl);
    snprintf(buffer, sizeof buffer, "Uncaught %.500s", t ? t : "value");
    free(t);
  }
  size_t n = strlen(buffer);
  char *copy = malloc(n + 1);
  if (copy) memcpy(copy, buffer, n + 1);
  *len = copy ? n : 0;
  return copy;
}

static char *static_text(const char *text, size_t *len) {
  size_t n = strlen(text);
  char *copy = malloc(n + 1);
  if (copy) memcpy(copy, text, n + 1);
  *len = copy ? n : 0;
  return copy;
}

int kui_realm_eval(kui_realm *r, const char *code, size_t len, double budget_ms, char **out, size_t *out_len) {
  *out = NULL;
  *out_len = 0;
  if (!r || !r->ctx) {
    *out = static_text("The realm is gone.", out_len);
    return KUI_CRASHED;
  }
  if (atomic_load(&r->cancelled)) {
    *out = static_text("The realm was disposed.", out_len);
    return KUI_CRASHED;
  }
  JSContext *ctx = r->ctx;
  r->interrupted = false;
  r->refused = false;
  r->deadline_ns = now_ns() + (int64_t)(budget_ms * 1e6);
  JS_UpdateStackTop(r->rt);

  int status = KUI_OK;
  JSValue result = JS_Eval(ctx, code, len, "block.js", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(result)) {
    JSValue error = JS_GetException(ctx);
    if (r->interrupted) {
      status = KUI_TIMEOUT;
      *out = static_text(atomic_load(&r->cancelled) ? "cancelled" : "interrupted", out_len);
    } else if (r->refused) {
      status = KUI_MEMORY;
      *out = static_text("out of memory", out_len);
    } else {
      status = KUI_THROWN;
      *out = describe_exception(ctx, error, out_len);
    }
    JS_FreeValue(ctx, error);
  } else if (JS_IsString(result)) {
    *out = text_of(ctx, result, "", out_len);
    if (!*out) {
      status = KUI_MEMORY;
      *out = static_text("out of memory", out_len);
    }
  } else {
    status = KUI_THROWN;
    *out = static_text("The run did not return text.", out_len);
  }
  JS_FreeValue(ctx, result);

  // Promise callbacks the block queued run now, under the same deadline; their results are not used.
  for (int i = 0; i < 64; i++) {
    JSContext *job = NULL;
    int ran = JS_ExecutePendingJob(r->rt, &job);
    if (ran <= 0) {
      if (ran < 0 && job) {
        JSValue error = JS_GetException(job);
        JS_FreeValue(job, error);
      }
      break;
    }
  }
  r->deadline_ns = INT64_MAX;
  if (!*out) {
    *out = static_text("", out_len);
    if (status == KUI_OK) status = KUI_MEMORY;
  }
  return status;
}

void kui_realm_cancel(kui_realm *r) {
  if (r) atomic_store(&r->cancelled, 1);
}

size_t kui_realm_memory(const kui_realm *r) {
  return r ? r->used : 0;
}

size_t kui_realm_peak(const kui_realm *r) {
  return r ? r->peak : 0;
}

void kui_realm_free(kui_realm *r) {
  if (!r) return;
  if (r->ctx) JS_FreeContext(r->ctx);
  if (r->rt) JS_FreeRuntime(r->rt);
  free(r);
}

void kui_string_free(char *text) {
  free(text);
}
