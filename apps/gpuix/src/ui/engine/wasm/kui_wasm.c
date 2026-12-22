// Kybern UI on desktop: one block's realm as a WebAssembly module (built by build.ts).
//
// The realm core is the phone's (`apps/mobile/modules/kybern-ui-sandbox/cpp/kui_sandbox.c`): its counting allocator, its
// interrupt handler and the same realm intrinsics, on the same vendored QuickJS-ng. This file adds what a module needs:
// - its exports (one realm per instance, text in and out through linear memory);
// - its only imports, two clocks and the time zone, so a block that broke the engine could still reach nothing;
// - fuel: build.ts makes every loop of the engine spend one unit, and block copies spend by size. When it runs out the
//   clock is read, and a run past its deadline and grace traps. QuickJS polls its own interrupt only in the bytecode
//   loop, regular expressions and a few array methods; string search, comparing, BigInt and the rest are cut off here.
//   A trapped instance is never used again (its session builds a new one and gives it the block's state back).

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#undef stdout
#undef stderr
#include <string.h>
#include <sys/time.h>
#include <time.h>

#include "../../../../../mobile/modules/kybern-ui-sandbox/cpp/kui_sandbox.c"

#define EXPORT(name) __attribute__((export_name(name)))
#define IMPORT(name) __attribute__((import_module("kui"), import_name(name)))

/** Milliseconds this thread has worked, from any fixed point. */
IMPORT("now") double kui_now(void);
/** Milliseconds since 1970. */
IMPORT("date") double kui_date(void);
/** Minutes east of UTC at `seconds` since 1970. */
IMPORT("zone") int kui_zone(double seconds);

// Fuel lives in a WebAssembly global (kui_fuel.s), which no write through linear memory can reach.
__asm__(".globaltype kui_fuel, i32\n");

static inline int fuel_get(void) {
  int v;
  __asm__("global.get kui_fuel\nlocal.set %0" : "=r"(v));
  return v;
}
static inline void fuel_set(int v) {
  __asm__("local.get %0\nglobal.set kui_fuel" : : "r"(v));
}

/** Loop turns between two looks at the clock: well under a millisecond of engine work. */
#define FUEL 20000
/** How long past the deadline QuickJS has to stop by itself, as a share of the budget, before the module traps. */
#define GRACE 0.5

static kui_realm *realm;
static double trap_at;
static char *out;
static size_t out_len;

/** Out of fuel: called from the engine's loops. */
void kui_refuel(void) {
  fuel_set(FUEL);
  if (trap_at != 0 && kui_now() > trap_at) __builtin_trap();
}

static inline void charge(size_t bytes) {
  int left = fuel_get() - (int)(bytes >> 7);
  if (left <= 0) kui_refuel();
  else fuel_set(left);
}

// Block copies are one instruction each, whatever their size: they pay by the byte.
void *memcpy(void *restrict to, const void *restrict from, size_t n) {
  if (n >= 128) charge(n);
  __asm__("local.get %0\nlocal.get %1\nlocal.get %2\nmemory.copy 0, 0" : : "r"(to), "r"(from), "r"(n) : "memory");
  return to;
}
void *memmove(void *to, const void *from, size_t n) {
  if (n >= 128) charge(n);
  __asm__("local.get %0\nlocal.get %1\nlocal.get %2\nmemory.copy 0, 0" : : "r"(to), "r"(from), "r"(n) : "memory");
  return to;
}
void *memset(void *to, int value, size_t n) {
  if (n >= 128) charge(n);
  __asm__("local.get %0\nlocal.get %1\nlocal.get %2\nmemory.fill 0" : : "r"(to), "r"(value), "r"(n) : "memory");
  return to;
}
int memcmp(const void *a, const void *b, size_t n) {
  if (n >= 128) charge(n);
  const unsigned char *x = a, *y = b;
  while (n >= 8 && *(const uint64_t *)x == *(const uint64_t *)y) x += 8, y += 8, n -= 8;
  for (; n; n--, x++, y++)
    if (*x != *y) return *x - *y;
  return 0;
}

// The clocks and the time zone, in place of the C library's, which would ask WASI.
int clock_gettime(clockid_t id, struct timespec *ts) {
  double ms = id == CLOCK_REALTIME ? kui_date() : kui_now();
  ts->tv_sec = (time_t)(ms / 1000);
  ts->tv_nsec = (long)((ms - (double)ts->tv_sec * 1000) * 1e6);
  return 0;
}
int gettimeofday(struct timeval *restrict tv, void *restrict zone) {
  (void)zone;
  double ms = kui_date();
  tv->tv_sec = (time_t)(ms / 1000);
  tv->tv_usec = (suseconds_t)((ms - (double)tv->tv_sec * 1000) * 1e3);
  return 0;
}
struct tm *localtime_r(const time_t *restrict at, struct tm *restrict tm) {
  memset(tm, 0, sizeof *tm);
  tm->tm_gmtoff = kui_zone((double)*at) * 60; // all QuickJS reads
  return tm;
}

// QuickJS's debug output, and with it the C library's files and the WASI calls behind them: there is nowhere to write.
FILE *const stdout = NULL, *const stderr = NULL;
char __stderr_FILE[256]; // named by the C library's formatter, for a message about `long double`
int fputs(const char *restrict text, FILE *restrict file) { return (void)text, (void)file, 0; }
void __stdio_exit_needed(void) {}
int __lockfile(FILE *file) { return (void)file, 0; }
void __unlockfile(FILE *file) { (void)file; }
int printf(const char *restrict format, ...) { return (void)format, 0; }
int fprintf(FILE *restrict file, const char *restrict format, ...) { return (void)file, (void)format, 0; }
int fputc(int c, FILE *file) { return (void)file, c; }
int putc(int c, FILE *file) { return (void)file, c; }
int putchar(int c) { return c; }
int puts(const char *text) { return (void)text, 0; }
size_t kui_fwrite(const void *restrict from, size_t size, size_t count, FILE *restrict file) { return (void)from, (void)size, (void)file, count; }

_Noreturn void abort(void) { __builtin_trap(); }
_Noreturn void exit(int code) {
  (void)code;
  __builtin_trap();
}

EXPORT("start") int kui_start(size_t memory_bytes, size_t stack_bytes) {
  if (realm) return 0;
  fuel_set(FUEL);
  realm = kui_realm_new(memory_bytes, stack_bytes);
  return realm != NULL;
}

/** Room for `len` bytes of code; `eval` takes it back. */
EXPORT("buffer") char *kui_buffer(size_t len) { return malloc(len + 1); }

EXPORT("eval") int kui_eval(char *code, size_t len, double budget_ms) {
  kui_string_free(out);
  out = NULL;
  code[len] = 0;
  trap_at = kui_now() + budget_ms * (1 + GRACE);
  fuel_set(FUEL);
  int status = kui_realm_eval(realm, code, len, budget_ms, &out, &out_len);
  trap_at = 0;
  free(code);
  return status;
}

EXPORT("out") const char *kui_out(void) { return out; }
EXPORT("out_len") size_t kui_out_len(void) { return out_len; }
EXPORT("used") size_t kui_used(void) { return kui_realm_memory(realm); }
EXPORT("peak") size_t kui_peak(void) { return kui_realm_peak(realm); }
