// The motion of a block's controls, stepped on a paused clock, and the rules a control keeps: its value shows before the
// block answers, the block wins when it clamps or refuses, and the arrow keys reach everything a pointer does.
//   bun src/ui/motion.verify.ts <out-dir> [dark|light] [reduced]
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.argv[2] ?? 'ui-motion'), theme = process.argv[3] ?? 'dark', reduced = process.argv[4] === 'reduced'
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(path.join(out, 'gpuix-scratch-'))
const f = await launchFixture(path.join(import.meta.dir, 'stream.fixture.tsx'), {
  GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: theme, KYBERN_REDUCED_MOTION: reduced ? '1' : '0', KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
  KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '', UI_EXAMPLE: 'controls', STREAM_CHUNK: '100000', STREAM_COMPLETE: '1', UI_WINDOW_HEIGHT: '1180',
})
const a = f.app
const id = (testId: string) => a.getByTestId(testId)
const says = async () => (await a.getByText('Block says').all()).length ? (await a.getByText('Block says').textContent()) : ''
const until = async (what: string, ok: () => Promise<boolean>, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ok()) return; await Bun.sleep(30) } assert.fail(what) }
/** Freeze, act, let React and the sandbox answer, then step. */
async function strip(name: string, act: () => Promise<unknown>, steps = [0, 40, 80, 120, 200, 320]) {
  await a.clock.pause()
  await act()
  await Bun.sleep(250)
  let at = 0
  for (const step of steps) { if (step > at) await a.clock.fastForward(step - at); at = step; await a.screenshot({ path: path.join(out, `${name}-${String(step).padStart(3, '0')}.png`) }) }
  await a.clock.resume()
  await Bun.sleep(150)
}
const press = (key: string) => a.call('keyDown', { key })
try {
  await id('ui-0-next').waitFor({ timeoutMs: 40_000 })
  await Bun.sleep(1200)
  await a.mouse.wheel({ x: 550, y: 400 }, 0, 3000)
  await Bun.sleep(300)
  // Steps: forwards, then back again half way.
  await strip('steps', () => id('ui-0-next').click())
  await strip('steps-reverse', async () => { await id('ui-0-next').click(); await Bun.sleep(120); await a.clock.fastForward(60); await id('ui-0-back').click() })
  await strip('segmented', async () => { const b = await id('ui-1').bounds(); await a.mouse.click({ x: b.x + b.width - 20, y: b.y + b.height / 2 }) })
  await until('the segmented control reached the block', async () => (await says()).includes('Month'))
  await press('left')
  await until('an arrow moves the segmented control', async () => (await says()).includes('Week'))
  await press('right')
  await until('and back', async () => (await says()).includes('Month'))
  const plot = await id('ui-2-plot').bounds()
  const point = (i: number) => ({ x: plot.x + 5 + (plot.width - 10) * i / 4, y: plot.y + plot.height / 2 })
  await a.mouse.click(point(3))
  await until('the chart point reached the block', async () => (await says()).endsWith('and 3'))
  await a.mouse.move({ x: 5, y: 5 })
  await press('left')
  await until('an arrow moves the chart selection', async () => (await says()).endsWith('and 2'))
  await a.screenshot({ path: path.join(out, 'chart-focus.png') })
  await strip('chart', () => id('ui-7').click())
  await until('the block moves the selection itself', async () => (await says()).endsWith('and 3'))
  // The slider shows the reader's own value first, then the one the block settled on.
  const drag = async (testId: string, to: number) => { const b = await id(`${testId}-slider`).bounds(); const y = b.y + b.height / 2; await a.mouse.down({ x: b.x + b.width * 0.3, y }); await a.mouse.move({ x: b.x + b.width * to, y }, { pressedButton: 0 }); return () => a.mouse.up({ x: b.x + b.width * to, y }) }
  const clamped = await drag('ui-3', 0.8)
  await a.screenshot({ path: path.join(out, 'slider-dragged.png') })
  await clamped()
  await until('the block clamps at 5', async () => (await says()).includes('says 5'))
  await Bun.sleep(400)
  await a.screenshot({ path: path.join(out, 'slider-clamped.png') })
  await press('left')
  await until('an arrow moves the slider', async () => (await says()).includes('says 4'))
  const refused = await drag('ui-4', 0.9)
  await a.screenshot({ path: path.join(out, 'slider-refused-0.png') })
  await refused()
  await Bun.sleep(1100)
  await a.screenshot({ path: path.join(out, 'slider-refused-1.png') })
  await strip('choice', () => a.getByText('valibot').click())
  await press('up')
  await a.screenshot({ path: path.join(out, 'choice-focus.png') })
  await press('enter')
  await Bun.sleep(400)
  await a.screenshot({ path: path.join(out, 'choice-keyboard.png') })
  await strip('copy', () => id('ui-6-copy').click())
  await a.getByText('Seattle').click()
  await Bun.sleep(900)
  await a.mouse.wheel({ x: 550, y: 400 }, 0, 150)
  await Bun.sleep(300)
  await a.screenshot({ path: path.join(out, 'choice-answered.png') })
  console.log('ok', theme, reduced ? 'reduced' : '')
} finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
process.exit(0)
