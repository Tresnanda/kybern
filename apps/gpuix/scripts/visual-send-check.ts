// An inline visual that is live stays on its row when the reader sends a prompt (#476). The real app with the embedded web
// view runs against a seeded scratch daemon whose Claude is a stand-in CLI (`perf/send/fake-claude.ts`, never a model). The
// last turn has prose, a visual and the reply under it, and an earlier turn sits above, so the list follows its tail. Once the
// visual is live, a prompt is typed into the composer and sent with Enter. The new user message, the running turn and the
// reply move the transcript, and after each the document must be placed over its slot again rather than left where it was
// before the send. Placements are read from `KYBERN_WEBVIEW_PLACE_LOG`, the log of what `webHost` sent the native host.
// On macOS the page is a WKWebView floating over the window, so what JS sent is not enough: the same log carries the native
// host's own report of where its view is drawn (Core Animation's presentation layer, `webview.m` `probe`), which must reach
// the placement's clip, and a capture of the real window (the automation screenshot leaves web views out) must show the
// page's bars the same distance above the caption GPUI draws under the figure as before the send.
//   VISUAL_SCRATCH=<…/gpuix-scratch/…> KYBERND=<kybernd> bun scripts/visual-send-check.ts [dark|light]
// Needs the embedded web view. On macOS that is native/build; on Linux it is native/build/libkybern-webview.so and WPE, or
// `KYBERN_GPUIX_RESOURCES` pointing at a folder that has them. `scripts/run-platform-checks.ts --checks visual-send` runs it on Linux.
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DATA_DIR, SCRATCH, connect, readState, startDaemon, stopPid } from '../visual/fixture.ts'
import { capture, launch, outputDir, pngPixels } from '../native/check-harness.ts'
import { BUNDLE_PAGE } from '../src/transcript/visual.pages.ts'

const variant = (process.argv[2] ?? 'dark') as 'dark' | 'light'
const out = outputDir('visual-send')
const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 20000) => { const end = Date.now() + ms; for (;;) { try { if (await check()) return } catch {} if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(50) } }

// ---- seed: a daemon whose `claude` is the stand-in, and a thread that ends with a visual and its reply ----
const old = readState()
if (old) stopPid(old.daemonPid)
rmSync(DATA_DIR, { recursive: true, force: true })
mkdirSync(DATA_DIR, { recursive: true })
// The turn stays running for a while, so the check sees the transcript with the running turn as well as after its reply.
const claude = path.join(import.meta.dir, '../perf/send/fake-claude.ts')
writeFileSync(path.join(DATA_DIR, 'settings.json'), JSON.stringify({ providers: { 'claude-code': { binary: claude, env: { FAKE_CLAUDE_TURN_MS: '2500' } } } }, null, 2))
const BROWSER = '154.0.8037.92'
const installed = path.join(homedir(), '.kybern/cache/html-preview', BROWSER), linked = path.join(DATA_DIR, 'cache/html-preview', BROWSER)
if (existsSync(installed) && !existsSync(linked)) { mkdirSync(path.dirname(linked), { recursive: true }); symlinkSync(installed, linked) }
const state = await startDaemon(false)
process.on('exit', () => stopPid(state.daemonPid))
const client = await connect(state)
const workspace = path.join(SCRATCH, 'workspace')
mkdirSync(workspace, { recursive: true })
const project = await client.call('projects.add', { path: workspace, name: 'visual-send' })
const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Visual send' })
const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
db.exec('PRAGMA busy_timeout = 5000')
const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }
const prose = (n: number) => Array.from({ length: n }, (_, i) => `Paragraph ${i + 1}: the threads route carries the transcript projection and its Markdown worker, so it weighs the most.`).join('\n\n')
// One turn, as an agent leaves it: prose, the visual it published, then its reply under the visual. The reader answers that.
const record = (turn: string, events: object[]) => {
  const at = Date.now() - 600_000
  events.forEach((ev, i) => insert.run(thread.id, turn, new Date(at + i * 1500).toISOString(), (ev as { kind: string }).kind, JSON.stringify(ev)))
  const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
  db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s, 'idle')
}
// An earlier turn above, so the transcript is taller than the window and follows its tail.
const earlier = randomUUID(), earlierAnswer = randomUUID(), turn = randomUUID(), answer = randomUUID()
record(earlier, [
  { kind: 'turn_started', message_id: randomUUID(), message: { parts: [{ type: 'text', text: 'Why is the app slow to open?' }] } },
  { kind: 'assistant_message_completed', message_id: earlierAnswer, origin: { kind: 'root' }, text: prose(8), thinking: null },
  { kind: 'turn_completed', stop_reason: 'completed', usage, cost_usd: 0, duration_ms: 1000, terminal_message_id: earlierAnswer },
])
record(turn, [
  { kind: 'turn_started', message_id: randomUUID(), message: { parts: [{ type: 'text', text: 'Show me the bundle sizes.' }] } },
  { kind: 'assistant_message_completed', message_id: randomUUID(), origin: { kind: 'root' }, text: prose(6), thinking: null },
])
const bundle = await client.call('threads.visuals.publish', { thread_id: thread.id, title: 'Bundle size by route', height: 320, html: BUNDLE_PAGE })
record(turn, [
  { kind: 'assistant_message_completed', message_id: answer, origin: { kind: 'root' }, text: prose(3), thinking: null },
  { kind: 'turn_completed', stop_reason: 'completed', usage, cost_usd: 0, duration_ms: 1000, terminal_message_id: answer },
])
db.close()
const docId = `visual:${thread.id}:${bundle.visual.id}`
// Without an installed preview browser (CI), the first snapshot starts the daemon's install: wait for it, or the picture
// fails while installing and a failed visual never goes live (as in `nowebview-app-check.ts`).
if (!existsSync(linked)) {
  const started = Date.now()
  for (;;) {
    const ready = await client.call('threads.visuals.snapshot', { thread_id: thread.id, visual_id: bundle.visual.id, width: 640, theme: { appearance: variant, variables: {} }, lock: null }).then(() => true, () => false)
    if (ready) break
    if (Date.now() - started > 600_000) throw Error('Timed out: the preview browser install')
    await Bun.sleep(2000)
  }
  console.log(`[visual-send] preview browser ready in ${Math.round((Date.now() - started) / 1000)} s`)
}

// ---- the app ----
const placeLog = path.join(SCRATCH, 'placements.jsonl')
writeFileSync(placeLog, '')
const clientDir = path.join(SCRATCH, 'client')
rmSync(clientDir, { recursive: true, force: true }); mkdirSync(clientDir, { recursive: true })
const f = await launch(path.join(import.meta.dir, '../src/main.tsx'), {
  KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: variant, KYBERN_DATA_DIR: DATA_DIR, KYBERN_CLIENT_CONFIG_DIR: clientDir, KYBERN_GPUIX_CREDENTIALS_DIR: path.join(SCRATCH, 'credentials'),
  KYBERN_ENVIRONMENT_NAME: 'Development environment', KYBERN_GPUIX_THREAD: thread.id, KYBERN_WEBVIEW_PLACE_LOG: placeLog,
  KYBERN_WINDOW_SIZE: process.env.KYBERN_WINDOW_SIZE ?? '1280x900',
})
const app = f.app
type Box = { x: number; y: number; width: number; height: number }
type Logged = { id: string; rect?: Box; clip?: Box; visible?: boolean; native?: { frame: Box; layer: Box; hidden: boolean } }
const logged = () => readFileSync(placeLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Logged).filter(entry => entry.id === docId)
/** The visual's slot (the box its document is placed over). */
const frame = async () => ((await app.getByTestId('visual-frame').all())[0]?.bounds ?? null) as Box | null
/** The document's last placement (its box and the visible part of it), or null when it was hidden last. */
const lastPlace = () => {
  const latest = logged().filter(entry => !entry.native).at(-1)
  return latest?.visible && latest.rect && latest.clip ? { rect: latest.rect, clip: latest.clip } : null
}
const placement = () => lastPlace()?.rect ?? null
/** macOS: where the host last reported its view drawn. */
const native = () => logged().filter(entry => entry.native).at(-1)?.native ?? null
const near = (a: Box, b: Box) => Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1
/** The document sits on its slot: placed, visible, within a pixel of the slot's bounds; on macOS also drawn there. */
const onSlot = async () => {
  const box = await frame(), last = lastPlace()
  if (!box || !last || Math.abs(box.x - last.rect.x) > 1 || Math.abs(box.y - last.rect.y) > 1 || Math.abs(box.height - last.rect.height) > 1) return false
  if (process.platform !== 'darwin') return true
  const drawn = native()
  return !!drawn && !drawn.hidden && near(drawn.layer, last.clip)
}
const describe = async () => `slot ${JSON.stringify(await frame())}, last placement ${JSON.stringify(lastPlace())}, drawn ${JSON.stringify(native()?.layer ?? null)}`
const shot = (name: string) => capture(f, `${out}/${name}-${variant}.png`, { webViews: true })
/**
 * macOS, from a capture of the real window: how far below the bottom of the page's bars (WebKit) the caption under the figure
 * (GPUI: its chart glyph and title, secondary grey) starts, in window points. A page left behind moves its bars, not the caption.
 */
const pageGap = (file: string, slot: Box) => {
  const image = pngPixels(file), scale = image.width / Number((process.env.KYBERN_WINDOW_SIZE ?? '1280x900').split('x')[0])
  let bottom = -1
  for (let y = 0; y < image.height; y++) {
    let blue = 0
    for (let x = Math.round((slot.x + 140) * scale); x < Math.round((slot.x + 380) * scale); x += 2) { const [r, g, b] = image.at(x, y) as [number, number, number]; if (b > 180 && r < 100 && g > 90 && g < 170) blue++ }
    if (blue > 20) bottom = y
  }
  if (bottom < 0) return null
  for (let y = bottom + 1; y < Math.min(image.height, bottom + 120 * scale); y++) {
    let grey = 0
    for (let x = Math.round((slot.x + 18) * scale); x < Math.round((slot.x + 198) * scale); x++) { const [r, g, b] = image.at(x, y) as [number, number, number]; if (r > 90 && r < 215 && Math.abs(r - g) < 12 && Math.abs(g - b) < 12) grey++ }
    if (grey > 6) return (y - bottom) / scale
  }
  return null
}
/** Capture the window until the page sits where it did over its caption (`gap`), or fail with the last capture. */
const assertDrawn = async (name: string, gap: number | null) => {
  const box = (await frame())!
  let seen: number | null = null
  await until(async () => { await shot(name); seen = pageGap(`${out}/${name}-${variant}.png`, box); return gap !== null && seen !== null && Math.abs(seen - gap) <= 1.5 }, `the page is drawn on its row (${name})`, 5000)
    .catch((error) => { console.log(`[visual-send] ${name}: page bars to caption ${seen} pt, before the send ${gap} pt; ${JSON.stringify(native())}`); throw error })
}
try {
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
  await until(async () => (await app.getByTestId('visual-live').count()) > 0, 'the visual on screen goes live', 30_000).catch(async (error) => {
    const count = (testId: string) => app.getByTestId(testId).count().catch(() => -1)
    console.log(`[visual-send] ${JSON.stringify({ cards: await count('visual-card'), figures: await count('visual-figure'), pictures: await count('visual-picture'), surfaces: await count('web-surface') })} ${await describe()}`)
    await shot('live-timeout').catch(() => {})
    throw error
  })
  await until(onSlot, 'the live document is placed on its slot', 10_000).catch(async (error) => { console.log(await describe()); throw error })
  const before = (await frame())!
  console.log(`before the send: ${await describe()}`)
  await shot('1-before-send')
  const gap = process.platform === 'darwin' ? pageGap(`${out}/1-before-send-${variant}.png`, before) : null
  if (process.platform === 'darwin') assert.ok(gap !== null && gap > 0, `The live page or its caption is missing from the window capture (gap ${gap})`)

  const prompt = 'Which route should we split first?'
  const composer = app.getByTestId('composer')
  await composer.fill(prompt)
  await composer.press('enter')
  // The new user message and the running turn push the visual up (the list follows the tail).
  await until(async () => ((await frame())?.y ?? before.y) < before.y - 20, 'the send moves the visual up', 15_000)
  await until(onSlot, 'the document follows its slot after the send', 5000).catch(async (error) => { console.log(await describe()); await shot('2-after-send-FAIL'); throw error })
  console.log(`after the send: ${await describe()}`)
  if (process.platform === 'darwin') await assertDrawn('2-after-send', gap); else await shot('2-after-send')

  // The stand-in's reply lands and the turn settles: the document is still on its slot.
  await until(async () => ((await app.call('getPaintedText', {})) as { text: string[] }).text.join(' ').includes(`Done: ${prompt}`), 'the reply', 20_000)
  await until(async () => (await app.getByTestId('stop').count().catch(() => 0)) === 0, 'the turn settles', 10_000).catch(() => {})
  await until(onSlot, 'the document follows its slot after the reply', 5000).catch(async (error) => { console.log(await describe()); await shot('3-after-reply-FAIL'); throw error })
  console.log(`after the reply: ${await describe()}`)
  if (process.platform === 'darwin') await assertDrawn('3-after-reply', gap); else await shot('3-after-reply')
  assert.ok((await app.getByTestId('visual-live').count()) > 0, 'the visual stays live through the send')
  console.log(`PASS ${variant}: the live visual stayed on its row through the send, the running turn and the reply${process.platform === 'darwin' ? ` (drawn there too: ${gap} pt above its caption throughout)` : ''}`)
} catch (error) { console.log(f.diagnostics().slice(-4000)); throw error } finally { await f.close(); client.close?.() }
process.exit(0)
