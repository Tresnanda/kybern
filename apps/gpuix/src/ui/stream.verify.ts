// A ```ui block streaming in the real transcript, then settling: screenshots mid-stream and settled, and a chart point
// chosen mid-stream that is still chosen once the block has moved to the settled answer (one session per block).
//   bun src/ui/stream.verify.ts <out-dir> [dark|light]
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { demoReply } from './examples.ts'

const out = process.argv[2] ?? 'ui-stream'
const theme = process.argv[3] ?? 'dark'
mkdirSync(out, { recursive: true })
const reply = demoReply('runs-chart')
const CHUNK = 48
// Hold just after the stats row opened: the chart is whole, the stats are arriving.
const stop = Math.ceil((reply.indexOf('<Stat ') + 30) / CHUNK)
// The chart is the block's first node (id `0`).
const scratch = mkdtempSync(path.join(path.resolve(out), 'gpuix-scratch-'))
const f = await launchFixture(path.join(import.meta.dir, 'stream.fixture.tsx'), {
  GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: theme, KYBERN_REDUCED_MOTION: '1', KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
  KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '', STREAM_STOP: String(stop), STREAM_HOLD_MS: '7000', STREAM_COMPLETE: '1', STREAM_CHUNK: String(CHUNK),
})
try {
  const plot = f.app.getByTestId('ui-0-plot')
  await plot.waitFor({ timeoutMs: 30_000 })
  await Bun.sleep(600)
  await f.app.screenshot({ path: path.join(out, `transcript-streaming-${theme}.png`) })
  const box = await plot.bounds()
  await f.app.mouse.click({ x: box.x + 5 + (box.width - 10) * 0.4, y: box.y + box.height / 2 }) // the third of six points
  await Bun.sleep(400)
  await f.app.screenshot({ path: path.join(out, `transcript-streaming-picked-${theme}.png`) })
  // The rest of the reply streams, then the turn settles (Copy and the footer appear under the settled answer).
  await Bun.sleep(9000)
  await f.app.getByTestId('ui-block').waitFor({ timeoutMs: 10_000 })
  await Bun.sleep(800)
  await f.app.screenshot({ path: path.join(out, `transcript-settled-${theme}.png`) })
  console.log('ok', theme)
} finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
process.exit(0)
