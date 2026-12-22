// What a ```ui reply costs while it is written and when the reader uses it, in the real transcript (`ui-perf-lab.tsx`).
//   bun scripts/ui-perf.ts <reply.md>… [--json out.json] [--shot dir]
// Needs a display and the patched addon. JS numbers are the JS thread's own (on macOS the UI thread too); `draw` is the native window
// draw (`KYBERN_FRAME_COSTS`), which on macOS runs on that same thread. Software rendering changes neither: both are CPU work.
import path from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { launchFixture } from '../src/requests/harness.ts'

const args = process.argv.slice(2)
const option = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1] }
const json = option('--json'), shots = option('--shot'), raw = option('--raw')
const all: Record<string, unknown>[] = []
for (const reply of args) {
  const base = path.join(homedir(), 'dev/tmp'); mkdirSync(base, { recursive: true })
  const scratch = mkdtempSync(path.join(base, 'ui-perf-'))
  writeFileSync(path.join(scratch, 'ssh'), '')
  let log = ''
  const f = await launchFixture(path.join(import.meta.dir, 'ui-perf-lab.tsx'), {
    GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: 'dark', KYBERN_REDUCED_MOTION: process.env.KYBERN_REDUCED_MOTION ?? '0', NODE_ENV: 'production',
    KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch, KYBERN_SSH_CONFIG: path.join(scratch, 'ssh'), KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '',
    KYBERN_FRAME_COSTS: '1', KYBERN_FULL_RATE: '1', UI_PERF_REPLY: path.resolve(reply),
  }, { stderr: chunk => { log += chunk } })
  let mark = 0
  const phase = async (name: string, run: () => Promise<unknown>) => {
    mark = log.length
    await run()
    const text = log.slice(mark)
    const js = [...text.matchAll(/\[ui-perf\] (\{.*\})/g)].map(m => JSON.parse(m[1]!) as Record<string, number | string>)
    const work = [...text.matchAll(/\[kybern-work\] renderMs=([\d.]+) layoutMs=([\d.]+) layoutCalls=(\d+)/g)].map(m => ({ render: +m[1]!, layout: +m[2]!, calls: +m[3]! }))
    const sorted = work.map(w => w.render).sort((a, b) => a - b)
    const at = (p: number) => +(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0).toFixed(1)
    const draw = { frames: work.length, median: at(0.5), p95: at(0.95), max: at(1), total: Math.round(sorted.reduce((a, b) => a + b, 0)), layoutCallsMedian: work.map(w => w.calls).sort((a, b) => a - b)[work.length >> 1] ?? 0 }
    const row = { reply: path.basename(reply, '.md'), name, js: js[0], ...(js[1] ? { settle: js[1] } : {}), draw }
    all.push(row); console.log(JSON.stringify(row))
  }
  const seen = async (what: string, ms = 90_000) => { const end = Date.now() + ms; while (!log.slice(mark).includes(what)) { if (Date.now() > end) throw new Error(`no ${what}: ${f.diagnostics()}`); await Bun.sleep(50) } }
  const root = f.app.getByTestId('stream-ready')
  const key = (k: string) => root.press(k)
  try {
    await root.waitFor({ timeoutMs: 30_000 })
    await Bun.sleep(800)
    await phase('stream', async () => { await key('f15'); await seen('"phase":"settle"') })
    if (shots) { mkdirSync(shots, { recursive: true }); await f.app.screenshot({ path: path.join(shots, `${path.basename(reply, '.md')}.png`) }) }
    const interact = (name: string, move: () => Promise<void>) => phase(name, async () => { await key('f13'); await move(); await Bun.sleep(200); await key('f14'); await seen('"phase":"interact"') })
    // Everything the pointer can cross in the visible part, at 60 moves a second.
    await interact('hover', async () => { for (let i = 0; i < 120; i++) { const t0 = performance.now(); await f.app.mouse.move({ x: 250 + (i * 5) % 600, y: 200 + (i * 4) % 480 }); await Bun.sleep(Math.max(0, 16 - (performance.now() - t0))) } })
    await interact('scroll', async () => { for (let i = 0; i < 90; i++) { const t0 = performance.now(); await f.app.mouse.wheel({ x: 550, y: 400 }, 0, i < 45 ? 40 : -40); await Bun.sleep(Math.max(0, 16 - (performance.now() - t0))) } })
  } finally { if (raw) writeFileSync(`${raw}-${path.basename(reply, '.md')}.log`, log); await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}
if (json) writeFileSync(json, JSON.stringify(all, null, 1))
process.exit()
