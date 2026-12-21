// Proves the packaged sandbox: a `--compile` binary built the way the package scripts build the app (the worker as its
// own entrypoint, its embedded path defined: `ui-sandbox-entry.ts`) runs a real ```ui block in the Worker instead of failing
// closed. Its entry is in `scripts/` and the app's in `packaging/`: both bundle from `apps/gpuix`, so the path is the same.
//   bun scripts/ui-compile-check.ts <out-dir>       builds and runs the binary, prints the block's first nodes
import path from 'node:path'
import { mkdirSync } from 'node:fs'
import { UI_SANDBOX_DEFINE, UI_SANDBOX_WORKER } from './ui-sandbox-entry.ts'

if (process.env.KYBERN_UI_COMPILE_CHECK_RUN === '1') {
  const { createGpuixUiSession } = await import('../src/ui/engine/index.ts')
  const { UI_FIXTURES } = await import('../../../packages/kybern-client/src/ui/fixtures/index.ts')
  const session = createGpuixUiSession({ act() {}, environment: () => ({ dark: true, reducedMotion: true, width: 600 }) })
  const timer = setTimeout(() => { console.log('timed out', JSON.stringify(session.state()).slice(0, 300)); process.exit(1) }, 10_000)
  session.subscribe(state => {
    if (state.status === 'streaming') return
    clearTimeout(timer)
    console.log(state.status, state.status === 'failed' ? state.error?.message : state.nodes.map(n => (n.kind === 'element' ? n.type : n.kind)).join(','))
    process.exit(state.status === 'ready' ? 0 : 1)
  })
  session.update(UI_FIXTURES[0]!.source, true)
} else {
  const out = path.resolve(process.argv[2] ?? 'ui-compile-check')
  mkdirSync(out, { recursive: true })
  const result = await Bun.build({
    // `KYBERN_UI_COMPILE_CHECK_NO_WORKER=1`: the control, built as the package scripts were before (it must fail closed).
    ...(process.env.KYBERN_UI_COMPILE_CHECK_NO_WORKER === '1' ? { entrypoints: [import.meta.path] } : { entrypoints: [import.meta.path, UI_SANDBOX_WORKER], define: UI_SANDBOX_DEFINE }), target: 'bun',
    compile: { outfile: path.join(out, 'ui-compile-check'), autoloadDotenv: false, autoloadBunfig: false, autoloadTsconfig: false, autoloadPackageJson: false },
  })
  if (!result.success) throw new AggregateError(result.logs, 'compile failed')
  const run = Bun.spawnSync([path.join(out, 'ui-compile-check')], { env: { ...process.env, KYBERN_UI_COMPILE_CHECK_RUN: '1' }, cwd: out })
  process.stdout.write(run.stdout); process.stderr.write(run.stderr)
  process.exit(run.exitCode ?? 1)
}
