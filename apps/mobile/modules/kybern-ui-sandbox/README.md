# Kybern UI sandbox (mobile)

Runs the code of Kybern UI blocks (```` ```ui ```` fences in replies) on the phone. Each block gets its own
QuickJS-ng realm on a native thread; Hermes never runs block code. The session, catalog and realm runtime are shared
with the desktop (`packages/kybern-client/src/ui/`); this module is the phone's `UiSandbox`.

```
index.ts            the Expo binding and the app's one shared sandbox (`mobileUiSandbox()`)
src/realms.ts       the shared `UiSandbox` over the native calls: realm lifecycle and the watchdog (pure, tested)
cpp/kui_sandbox.c   the realm core both platforms call: allocator, interrupt, eval
android/            JNI (`kui_jni.c`) and the Kotlin module; CMake builds QuickJS-ng into libkybern-ui-sandbox.so
ios/                the Swift module over the same C core; the podspec is at this folder's root
vendor/quickjs-ng/  QuickJS-ng 0.18.0, unmodified (MIT, see its LICENSE)
test/               `kui_host.c`, a stdio host for the C core, and `sandbox.test.mjs`
```

## Limits

- **Memory** is a hard cap: every byte a realm's runtime takes comes from `kui_sandbox.c`'s allocator, which counts
  it (16-byte header per block) and refuses any request that would cross `UI_LIMITS.memoryBytes`. QuickJS then
  throws an out-of-memory error, which the session reports. The only allocations outside it are a few bounded
  scratch buffers in libregexp and dtoa. Typed arrays are not in the realm at all.
- **CPU**: an interrupt handler stops a run once its thread has worked `UI_LIMITS.runMs` (CPU time, so a slow or busy phone
  does not stop good blocks; the session gives a run that hits it one more try with five times as long; QuickJS polls it in the bytecode loop and in
  regular-expression backtracking). String search, sorting, BigInt and other native code never polls: every loop
  of the engine also spends fuel (`cpp/kui_meter.h`, included by the build), and a run half as long again past its deadline is
  left where it stands; that realm only gives back its memory. Disposing a realm cancels its run at the next poll.
- **Thread**: all realms live on one thread with an 8 MB stack (GCD and default pool threads are too small for a
  512 KB JS stack plus native frames); runs from different blocks queue on it. If a native answer is late by more
  than 4 s, `realms.ts` gives the realm up and the block shows its source.
- **Nothing of the host**: base objects, Date, RegExp, JSON, Proxy, Map/Set, Promise, BigInt and WeakRef only; no
  `quickjs-libc`, no host functions. Text goes in as a script and comes out as the string it returns.

Asserts are compiled out (`NDEBUG`): a failed assert would abort the whole app.

## Checks

```sh
pnpm test:sandbox     # compiles the C core with the vendored engine (needs cc) and runs the shared session over it
```

It checks the twelve shared fixtures, a reader event, a Choice reply, that the realm has no host globals, and that an
endless loop, catastrophic backtracking and three memory bombs stop (the cap held at 8078 KiB of 8192 KiB). It prints
first-draw and per-event times and memory per realm.

In a development build, `kybern://dev-ui` opens the fixtures gallery with the sandbox's numbers.

## Expo Go

Expo Go cannot load this module. There `uiSandboxAvailable` is false and every block shows its source with "Update the
app to see this as an interactive block". Use a development build (`pnpm android` / `pnpm ios`) to see blocks.

## Updating QuickJS-ng

Replace the files in `vendor/quickjs-ng/` with those of a new release (the list is in `android/CMakeLists.txt` and the
podspec), then run `pnpm test:sandbox` and rebuild both apps. A native change needs a new binary; an EAS Update can't
deliver it.
