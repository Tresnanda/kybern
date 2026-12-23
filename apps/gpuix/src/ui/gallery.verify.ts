// A gallery used as a reader uses it, in a real window: the viewer opens from a picture, goes on with the arrow keys and closes back
// into the one it shows; the comparison switches to an overlay whose divider follows the pointer and the keys.
//   NAPI_RS_NATIVE_LIBRARY_PATH=…patched.node KYBERN_VERIFY_OUTPUT=<dir> bun src/ui/gallery.verify.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { UI_FIXTURES } from '../../../../packages/kybern-client/src/ui/fixtures/index.ts'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.KYBERN_VERIFY_OUTPUT ?? 'ui-gallery-verify')
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(path.join(out, '.scratch-'))
const file = path.join(scratch, 'sheet.json'), hosts = path.join(scratch, 'ssh_config')
writeFileSync(file, JSON.stringify({ width: 680, columns: [[{ caption: 'before-after', source: UI_FIXTURES.find(f => f.name === 'before-after')!.source }]] }))
writeFileSync(hosts, '')
const f = await launchFixture(path.join(import.meta.dir, '../../scripts/kit9-gallery-entry.tsx'), {
  KIT_SECTION: 'ui-sheet', UI_SHEET: file, KIT_SIZE: '1100x900', KYBERN_APPEARANCE: process.env.UI_THEME ?? 'dark', KYBERN_OPAQUE: '1', KYBERN_NO_ACTIVATE: '1', GPUIX_BACKGROUND: '1',
  KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch, KYBERN_SSH_CONFIG: hosts, KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '',
})
const { app } = f
const until = async (what: string, test: () => Promise<boolean>) => {
  for (let i = 0; i < 60; i++) { if (await test().catch(() => false)) return; await Bun.sleep(100) }
  throw new Error(`never happened: ${what}`)
}
const shot = async (name: string) => { await Bun.sleep(400); await app.screenshot({ path: path.join(out, `${name}.png`) }) }
const viewer = app.getByTestId('image-lightbox'), bar = app.getByTestId('image-lightbox-bar'), caption = app.getByTestId('image-lightbox-caption')
const says = (text: string) => async () => (await bar.textContent()).includes(text)
try {
  const picture = (id: string) => app.getByTestId(`ui-${id}-picture`)
  await until('the phone screens', async () => (await picture('4.2').count()) === 1)
  await picture('4.0').click()
  await viewer.waitFor({ timeoutMs: 5000 })
  // The missing file has nothing to show, so there are three.
  await until('1 of 3', says('1 of 3'))
  await shot('1-viewer')
  await viewer.press('right')
  await until('2 of 3', says('2 of 3'))
  assert.equal((await caption.textContent()).trim(), 'Account')
  await app.getByTestId('image-lightbox-next').click()
  await until('3 of 3', says('3 of 3'))
  await viewer.press('right')
  await shot('2-last')
  assert.ok(await says('3 of 3')(), 'the last picture is the end')
  await app.getByTestId('image-lightbox-close').click()
  await until('the viewer closed', async () => (await viewer.count()) === 0)
  await shot('3-closed')

  const mode = app.getByTestId('ui-2.0-mode')
  await mode.getByText('Overlay').click()
  const divider = app.getByTestId('ui-2.0-divider')
  await divider.waitFor({ timeoutMs: 5000 })
  const box = await divider.bounds()
  await shot('4-overlay')
  await app.call('click', { x: box.x + box.width * 0.25, y: box.y + 40 })
  await shot('5-pressed')
  for (let i = 0; i < 3; i++) await divider.press('shift-right')
  await shot('6-keys')
  await mode.getByText('Side by side').click()
  await until('side by side again', async () => (await divider.count()) === 0)
  console.log('gallery ok', out)
} catch (error) {
  await shot('failed').catch(() => {})
  throw error
} finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
process.exit()
