// Makes every loop of QuickJS-ng spend a unit of fuel, without a change to its source: the build includes this file before
// each of the engine's (`-include`). QuickJS polls its interrupt in the bytecode loop, in regular expressions and in some
// array methods; a string search, a sort of long strings or BigInt arithmetic can run for minutes without one, and all
// realms share one thread. When the fuel runs out `kui_refuel` (kui_sandbox.c) reads the clock and, past the deadline,
// leaves the run where it stands.
//
// `while (0)`, the tail of every statement macro, is left alone.

#ifndef KUI_METER_H
#define KUI_METER_H

// The system's headers first: only the engine's own loops are metered.
#include <assert.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <fenv.h>
#include <inttypes.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <malloc/malloc.h>
#elif defined(__linux__)
#include <malloc.h>
#endif

extern int kui_fuel;
void kui_refuel(void);

static inline void kui_spend(void) {
  if (__builtin_expect(--kui_fuel <= 0, 0)) kui_refuel();
}
/** Copies and comparisons are one call whatever their size: they pay by the byte. */
static inline size_t kui_charge(size_t bytes) {
  if (bytes >= 128 && (kui_fuel -= (int)(bytes >> 7)) <= 0) kui_refuel();
  return bytes;
}

#define while(...) while ((__builtin_constant_p(!(__VA_ARGS__)) && !(__VA_ARGS__)) ? 0 : (kui_spend(), (__VA_ARGS__)))
#define for(...) for (__VA_ARGS__) if (kui_spend(), 0) {} else
#undef memcpy
#undef memmove
#undef memset
#undef memcmp
#define memcpy(to, from, n) (memcpy)(to, from, kui_charge(n))
#define memmove(to, from, n) (memmove)(to, from, kui_charge(n))
#define memset(to, value, n) (memset)(to, value, kui_charge(n))
#define memcmp(a, b, n) (memcmp)(a, b, kui_charge(n))

#endif
