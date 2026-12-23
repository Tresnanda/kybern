// A `Frame` in a window: a tap on the canvas acts, a click beside its controls opens it at full size, and it is as live there.
//   bun scripts/ui-frame.verify.ts <out-dir> [block.ui]
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { launchFixture } from '../src/requests/harness.ts'

const out = path.resolve(process.argv[2] ?? 'ui-frame'), own = process.argv[3]
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(path.join(out, 'scratch-'))
const source = own ? readFileSync(own, 'utf8') : `<script>const [n, setN] = useState(0)</script>
<Frame device="phone" caption="Counter"><Box style={{ padding: "80px 24px", gap: 16 }}><Text style={{ fontSize: 28, fontWeight: 700 }}>Count {n}</Text>
<button key="add" onClick={() => setN(n + 1)} hover={{ background: "#0060df" }} style={{ height: 50, borderRadius: 14, background: "#0a84ff", color: "#fff" }}>Add one</button>
<Box style={{ height: 300, overflowY: "auto", gap: 8 }}>{Array.from({ length: 20 }, (_, i) => <Text key={i}>Row {i}</Text>)}</Box></Box></Frame>`
writeFileSync(path.join(scratch, 'sheet.json'), JSON.stringify({ width: 680, columns: [[{ caption: 'frame', source }]] }))
writeFileSync(path.join(scratch, 'ssh'), '')
const f = await launchFixture(path.join(import.meta.dir, 'kit9-gallery-entry.tsx'), {
  KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch, KYBERN_SSH_CONFIG: path.join(scratch, 'ssh'), KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '',
  KYBERN_NO_ACTIVATE: '1', GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_REDUCED_MOTION: '1', KYBERN_APPEARANCE: 'dark', KIT_SECTION: 'ui-sheet', UI_SHEET: path.join(scratch, 'sheet.json'), KIT_SIZE: '1000x1000',
})
const a = f.app, id = (name: string) => a.getByTestId(name)
const until = async (what: string, ok: () => Promise<boolean>) => { for (const end = Date.now() + 5000; Date.now() < end;) { if (await ok()) return; await Bun.sleep(40) } assert.fail(what) }
const shows = (text: string) => async () => (await a.getByText(text).all()).length > 0
const there = (name: string) => async () => (await id(name).all()).length > 0
try {
  await id('ui-0-canvas').waitFor({ timeoutMs: 40_000 })
  await Bun.sleep(800)
  await a.screenshot({ path: path.join(out, 'inline.png') })
  if (!own) {
    await id('ui-0.0.@add').click()
    await until('the tap reached the block', shows('Count 1'))
    assert.ok(!(await there('ui-frame-viewer')()), 'a control does not open the viewer')
  }
  const b = await id('ui-0-canvas').bounds()
  await a.mouse.click({ x: b.x + 20, y: b.y + 18 })
  await until('the viewer opened', there('ui-frame-viewer'))
  await Bun.sleep(500)
  await a.screenshot({ path: path.join(out, 'opened.png') })
  if (!own) {
    const viewer = await id('ui-frame-viewer').bounds()
    assert.ok(viewer.width > b.width, 'larger than in the reply')
    await id('ui-0.0.@add-full').click()
    await until('it is live in the viewer', shows('Count 2'))
    await a.call('keyDown', { key: 'escape' })
    await until('Escape closes it', async () => !(await there('ui-frame-viewer')()))
  }
  console.log('ok')
} finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
process.exit()
