// A skill picked from the `$` menu renders as its chip on the very first frame, before any further typing: the native text
// already holds the chip's label (icon room + name) and the accent decoration covers it. Before the fix the pick wrote the
// raw `$review-ui` with the references of the previous render, and the chip only appeared after the next keystroke.
//   bun src/composer/skill-token.verify.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { launchFixture } from '../requests/harness.ts'
import { pngPixels } from '../../native/clip-pixels.ts'
const out = process.env.KYBERN_VERIFY_OUTPUT ?? '/Users/mymac/projects/ade/previews/composer-tray/skill-token'
mkdirSync(out, { recursive: true })
const until = async (check: () => Promise<boolean>, label: string) => { for (let i = 0; i < 100; i++) { try { if (await check()) return } catch {} await Bun.sleep(40) } throw Error(`Timed out: ${label}`) }
/** `--color-accent-blue` of each appearance (`shared/lib/kit/theme/theme.logic.ts`). */
const accents = { dark: [0x6f, 0x97, 0xe8], light: [0x2f, 0x62, 0xcc] } as const
for (const variant of ['dark', 'light'] as const) {
  const scratch = mkdtempSync(tmpdir() + '/gpuix-skill-')
  const f = await launchFixture(import.meta.dir + '/conversation.fixture.tsx', { GPUIX_BACKGROUND: '1', KYBERN_APPEARANCE: variant, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch, KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '' })
  try {
    const app = f.app, composer = app.getByTestId('composer')
    await app.getByTestId('conversation-ready').waitFor()
    await until(async () => (await app.getByTestId('connected').textContent()) === 'open', 'connected')
    const painted = async () => String((await app.call('getPaintedText', {})).text)
    const menu = async () => (await app.getByTestId('completion').count()) > 0
    await composer.fill('$review')
    await until(menu, 'skill menu')
    await until(async () => (await painted()).includes('Review an interface change'), 'skill row')
    await composer.press('enter')
    await until(async () => !(await menu()), 'menu closed')
    await Bun.sleep(250)
    const first = await painted()
    await app.screenshot({ path: `${out}/picked-${variant}.png` })
    console.log(`painted after pick: ${JSON.stringify(first.slice(first.indexOf('review-ui') - 12, first.indexOf('review-ui') + 14))}`)
    assert.ok(!first.includes('$review-ui'), 'the raw $review-ui token never paints')
    assert.ok(first.includes('  review-ui'), 'the chip label (icon room + name) paints at once')
    // The text alone was right before the fix too; what was missing is the chip's accent (`--color-accent-blue`).
    // Counted in logical pixels (the capture's scale is 2 on a Retina Mac, the display scale elsewhere), within 40 per channel.
    const box = await composer.bounds(), png = pngPixels(`${out}/picked-${variant}.png`)
    const scale = png.width / (await app.getByTestId('conversation-ready').bounds()).width
    const [red, green, blue] = accents[variant]
    let hits = 0
    for (let y = Math.round(box.y * scale); y < Math.round((box.y + Math.min(box.height, 24)) * scale); y++) {
      for (let x = Math.round(box.x * scale); x < Math.round((box.x + 200) * scale); x++) {
        const [r, g, b] = png.at(x, y)
        if (Math.abs(r! - red) <= 40 && Math.abs(g! - green) <= 40 && Math.abs(b! - blue) <= 40) hits++
      }
    }
    const accent = hits / (scale * scale)
    console.log(`accent pixels after pick: ${accent.toFixed(1)} (scale ${scale})`)
    assert.ok(accent > 10, 'the chip is decorated on the first frame, before any further typing')
    await composer.press('x')
    await Bun.sleep(250)
    await app.screenshot({ path: `${out}/typed-${variant}.png` })
    // A skill written as `/name` is the same chip once it is finished, and the caret stays where the typing is.
    await composer.fill('')
    for (const key of ['/', ...'review-ui']) await composer.press(key)
    await until(menu, 'command menu')
    assert.ok(!(await painted()).includes('  review-ui'), 'a name still being typed stays text')
    await composer.press('escape')
    await composer.press('space')
    await until(async () => (await painted()).includes('  review-ui') && !(await painted()).includes('/review-ui'), 'the typed skill becomes its chip')
    for (const key of 'now') await composer.press(key)
    await until(async () => (await painted()).includes('  review-ui now'), 'typing goes on after the chip')
    await Bun.sleep(150)
    await app.screenshot({ path: `${out}/slash-${variant}.png` })
    console.log(`ok ${variant}`)
  } finally { await f.close() }
}
process.exit(0)
