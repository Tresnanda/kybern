// Kybern UI block realms on QuickJS-ng: the C core both platforms call (Android through JNI, iOS from Swift).
//
// A realm is one QuickJS runtime and context with nothing of the host in it: standard JavaScript only (no typed
// arrays, no std/os modules, no host functions). The only way in is evaluating a string, the only way out is the
// string the evaluation returns. Limits are enforced here, not by QuickJS's own accounting:
// - memory: every byte the runtime takes comes from this file's allocator, which refuses any request past the cap;
// - CPU: an interrupt handler stops the run at its deadline (QuickJS polls it in its bytecode loop and in regular
//   expression backtracking), or when another thread cancels the realm. A run inside native code that never polls is
//   left half way soon after (`kui_meter.h`); that realm then only reports `KUI_CRASHED` and is freed as usual.
// A realm is not thread-safe: the platform calls everything but `kui_realm_cancel` from one thread.

#ifndef KUI_SANDBOX_H
#define KUI_SANDBOX_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct kui_realm kui_realm;

enum {
  KUI_OK = 0,
  /** The code threw (or did not return a string): `out` holds "Name: message". */
  KUI_THROWN = 1,
  /** The deadline passed or the realm was cancelled. */
  KUI_TIMEOUT = 2,
  /** An allocation past the memory cap was refused. */
  KUI_MEMORY = 3,
  /** The realm could not be used. */
  KUI_CRASHED = 4,
};

/** A fresh realm, or NULL. `memory_bytes` caps everything the runtime allocates; `stack_bytes` its JS stack. */
kui_realm *kui_realm_new(size_t memory_bytes, size_t stack_bytes);

/**
 * Evaluates `code` (UTF-8, `len` bytes, and `code[len]` must be 0) as a global script, then runs queued promise jobs
 * under the same deadline. Returns a KUI_ status; `*out` is a malloc'd UTF-8 string (the completion value on KUI_OK,
 * a message otherwise) of `*out_len` bytes, to be released with `kui_string_free`.
 */
int kui_realm_eval(kui_realm *realm, const char *code, size_t len, double budget_ms, char **out, size_t *out_len);

/** Stops the run in progress at its next interrupt poll, and every later one. Safe from any thread. */
void kui_realm_cancel(kui_realm *realm);

/** Bytes the realm's runtime holds now (allocator headers included). */
size_t kui_realm_memory(const kui_realm *realm);

/** The most bytes the realm has held at once. */
size_t kui_realm_peak(const kui_realm *realm);

void kui_realm_free(kui_realm *realm);

void kui_string_free(char *text);

/** The engine, for diagnostics ("quickjs-ng 0.18.0"). */
const char *kui_engine(void);

#ifdef __cplusplus
}
#endif

#endif
