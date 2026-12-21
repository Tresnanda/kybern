// What a `bun build --compile` of GPUIX needs for the Kybern UI sandbox Worker (`src/ui/engine/sandbox.ts`).
// `--compile` embeds a worker only as an entrypoint of its own, at its path from the common folder of all entrypoints
// (`apps/gpuix`, since the app's entry is in `packaging/`), and every bundled module's `import.meta.url` is the binary,
// so the engine is told that path at build time. Without both, every ```ui block fails closed and shows its source.
// `bun scripts/ui-compile-check.ts <dir>` proves it on a real binary.
import path from 'node:path'

const root = path.resolve(import.meta.dir, '..')
/** Add to `entrypoints`. */
export const UI_SANDBOX_WORKER = path.join(root, 'src/ui/engine/sandbox.worker.ts')
/** Spread into `define`: the worker's embedded path, relative to the bundle root. */
export const UI_SANDBOX_DEFINE = { 'process.env.KYBERN_UI_SANDBOX_WORKER': JSON.stringify(`./${path.relative(root, UI_SANDBOX_WORKER)}`) }
