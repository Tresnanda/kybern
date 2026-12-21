# Kybern UI engine (GPUIX)

Runs ```ui blocks: the shared session (`packages/kybern-client/src/ui/session.ts`) with GPUIX's compiler and
sandbox injected.

```ts
import { createGpuixUiSession } from './ui/engine/index.ts'

const session = createGpuixUiSession(host)       // host: UiHost (act, environment)
session.update(fenceBody, fenceClosed)           // on every text update of the fence
session.subscribe((state) => …)                  // UiBlockState: nodes, status, revision, animating
session.dispatch(ref.$handler, [value])          // a reader event on a node's handler prop
session.setVisible(false)                        // offscreen, hidden window, inactive pane: timers stop
session.dispose()                                // the row went away
```

- `jsx.ts`: sucrase's JSX transform only (pure JavaScript, also runs on Hermes).
- `quickjs.ts`: one QuickJS runtime per block (own heap, cap and deadline), typed arrays off.
- `sandbox.ts`: every realm in one shared Bun Worker (`sandbox.worker.ts`); a watchdog replaces the worker when a
  run outlives its deadline by 2 s or grows the process by 192 MB. `createInlineSandbox` runs realms on the
  calling thread (tests, measurements, fallback).

## Packaging

- The worker is a separate entry: a `bun build --compile` app must list `src/ui/engine/sandbox.worker.ts` as an
  entrypoint, or `createWorkerSandbox` cannot start it (the engine then falls back to the calling thread).
- The QuickJS WebAssembly file is imported with `with { type: 'file' }`, which `--compile` embeds.

## QuickJS limits

QuickJS checks its interrupt every ~10,000 bytecodes, and large plain arrays and typed arrays are allocated past
`setMemoryLimit`. So a loop of slow native calls (`a.push(new Array(1e5).fill(7))`) can run for seconds and grow
the heap by gigabytes. Typed arrays are switched off; the worker's watchdog bounds the rest. Blocks must
never run on the UI thread in the shipped app.

QuickJS has no `Intl`. The shared prelude adds a small English stand-in (`packages/kybern-client/src/ui/intl.ts`).

## Measurements

`bun scripts/ui-engine-measure.ts` prints first-commit latency, per-event cost, update cost, memory per block and
bundle sizes.
