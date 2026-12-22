# Kybern UI engine (GPUIX)

Runs ```ui blocks: the shared session (`packages/kybern-client/src/ui/session.ts`) with GPUIX's compiler and
sandbox injected.

```ts
import { createGpuixUiSession, warmUiEngine } from './ui/engine/index.ts'

warmUiEngine()                                   // a reply holds a ```ui fence: get ready (returns at once)
const session = createGpuixUiSession(host)       // host: UiHost (act, environment)
session.update(fenceBody, fenceClosed)           // on every text update of the fence
session.subscribe((state) => …)                  // UiBlockState: nodes, status, revision, animating
session.dispatch(ref.$handler, [value])          // a reader event on a node's handler prop
session.setVisible(false)                        // offscreen, hidden window, inactive pane: timers stop
session.dispose()                                // the row went away
```

- `jsx.ts`: sucrase's JSX transform only (pure JavaScript, also runs on Hermes).
- `sandbox.ts`, `sandbox.worker.ts`: every block's realm in one shared Bun Worker, so block code never runs on the UI
  thread. `createInlineSandbox` runs realms on the calling thread, for tests and measurements.
- `quickjs.ts`: one WebAssembly instance of the engine per block.
- `wasm/`: the engine, our own build of QuickJS-ng.

## What a block's code can reach

Standard JavaScript and the block runtime (`realm.ts`). The module imports a clock, the date and the time zone and nothing
else, so a block that broke QuickJS itself would still be inside its own linear memory. Text goes in as a script and comes
out as the string it returns, and the session trusts none of that string.

## Limits, from the inside out

| Limit | Where | What happens |
| --- | --- | --- |
| 32 MB of heap (`UI_LIMITS.memoryBytes`) | the phone's counting allocator, `kui_sandbox.c` | an allocation is refused; QuickJS throws "out of memory" |
| 50 ms (`runMs`), then 250 ms | QuickJS's interrupt, in bytecode and regular expressions | the run stops; the session tries once more with five times as long |
| half as long again | fuel: every loop of the engine spends some, and looks at the clock when it runs out | the instance traps; string search, sorting and BigInt never poll QuickJS's interrupt |
| 48 MB per instance | the module's memory maximum | growth fails |
| 192 MB for all blocks | `TOTAL_BYTES` | the largest instance is dropped |
| no answer for 8 s | the watchdog in `sandbox.ts` | the worker is replaced |

Times are the worker thread's CPU time (`process.threadCpuUsage`), so a busy computer makes a block slow and never stops a
good one. Only the watchdog uses the clock on the wall.

A block that loses its realm to any of these gets a new one with the `useState` values of its last good run (what JSON can
hold, up to 64 KB). So does every other block when the watchdog replaces the worker: they carry on where they were.

## The engine (`wasm/`)

Built from the phone's sources (`apps/mobile/modules/kybern-ui-sandbox`: the realm core and QuickJS-ng 0.18.0, unmodified)
plus `kui_wasm.c`, with a pinned wasi-sdk that the script downloads and checks:

```sh
bun src/ui/engine/wasm/build.ts            # 15 s after the first download (190 MB); commit both kui_sandbox.* files
bun src/ui/engine/wasm/build.ts --check    # build again and compare with the committed file
```

`engine.test.ts` fails when a source changed and the module was not built again. The build itself fails when a loop of the
engine has no meter (the bytecode loop aside, which polls by itself) or when the module imports anything new.

QuickJS has no `Intl`. The shared prelude adds a small English stand-in (`packages/kybern-client/src/ui/intl.ts`).

## Packaging

- The worker is a separate entry: a `bun build --compile` app must list `src/ui/engine/sandbox.worker.ts` as an
  entrypoint and name its embedded path (`scripts/ui-sandbox-entry.ts`), or every block shows its source.
- The WebAssembly file is imported with `with { type: 'file' }`, which `--compile` embeds.
- `bun scripts/ui-compile-check.ts <dir>` proves both on a real binary; the platforms workflow runs it as `ui-compile`.

## Attacking it

`scripts/ui-redteam/` holds the hostile blocks and the fuzzer (its README says how to run them). `redteam.test.ts` runs the
corpus here on every `bun test`.

## Measurements

`bun scripts/ui-engine-measure.ts` prints first-commit latency, per-event cost, update cost, memory per block and
bundle sizes.

22 December 2026, Bun 1.4.5 on Fedora (6 CPUs, load 2 to 4), against the `quickjs-emscripten` build this one replaced:

| | Before | Now |
| --- | --- | --- |
| WebAssembly file | 491 KB | 713 KB |
| Engine and worker JavaScript, minified | 306 + 66 KB | 259 + 13 KB |
| First commit, block already streaming (median) | 1.8 ms | 1.6 ms |
| First commit of a new block (median) | 5.8 ms | 4.8 ms |
| Reader event to commit | 0.4 to 0.6 ms | 0.4 to 0.5 ms |
| First block of the app, engine cold / made ready | not measured | about 30 ms / 20 ms |
| Heap per block | 105 KB | 204 KB |
| Process memory per further block | not measured | 0.54 MB |
| A bomb of large arrays | +1.5 GB in 4 s, then every block reset | stops at 32 MB in 0.1 s, alone |

Plain loops, calls and sorts run at the old engine's speed; large JSON is about a quarter slower.
