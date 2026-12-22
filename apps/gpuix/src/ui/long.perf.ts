// A long thread with a Kybern UI block in each of 20 settled turns and one streaming at the end, against the same thread
// with every block as a plain code fence: time to the first painted window and the process's CPU while the tail streams.
//   bun src/ui/long.perf.ts [turns=20] [seconds=10] [stream=1]   (stream=0: the live reply stays empty, an idle thread)
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { launchFixture } from '../requests/harness.ts'

const turns = process.argv[2] ?? '20'
const seconds = Number(process.argv[3] ?? 10)
const stream = process.argv[4] !== '0'
const ticks = () => (pid: number) => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' '); return Number(f[11]) + Number(f[12]) }
for (const control of ['1', '0', '1', '0']) {
  const scratch = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'gpuix-scratch-uiperf-'))
  const started = performance.now()
  const f = await launchFixture(path.join(import.meta.dir, 'stream.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: 'dark', KYBERN_REDUCED_MOTION: '1', KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
    KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '', UI_LONG: turns, UI_CONTROL: control, STREAM_INTERVAL: '120', STREAM_CHUNK: '12', ...(stream ? {} : { STREAM_STOP: '0' }),
  })
  try {
    await f.app.getByTestId('stream-ready').waitFor({ timeoutMs: 180_000 })
    const ready = performance.now() - started
    await Bun.sleep(2000)
    const read = ticks(), before = read(f.pid), t0 = performance.now()
    await Bun.sleep(seconds * 1000)
    const cpu = ((read(f.pid) - before) / 100) / ((performance.now() - t0) / 1000) * 100
    console.log(`${control === '1' ? 'code fences' : 'ui blocks  '}  turns=${turns}  ready=${ready.toFixed(0)} ms  cpu ${stream ? 'while streaming' : 'idle'}=${cpu.toFixed(1)}%`)
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}
process.exit(0)
