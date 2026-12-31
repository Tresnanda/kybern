// A reply's videos, driven in a real window: the thumbnail, play, pause, scrub, the large player, one at a time, a missing
// file, and the picture as part of the chat: it scrolls and clips with it, and menus, dialogs and notices cover it. Its own
// scratch daemon and thread. `VIDEO_FILES` is a folder with `wide.mp4`, `tall.mp4`, `clip.webm` and `turned.mp4` (filmed on a
// phone held upright: its picture is stored on its side), all of ffmpeg's `testsrc2`: its strong colours are how the check
// finds a picture.
//   VIDEO_FILES=<dir> KYBERND=<kybernd> VISUAL_SCRATCH=<…/gpuix-scratch/video> bun src/transcript/video.check.ts <out> [dark|light]
// `VIDEO_STEP=send` only sends a message while one plays, `play` stops before the other thread. `VIDEO_RELAY=1` brings them as another machine's come.
// On macOS and Windows `VIDEO_NATIVE=1` plays with the system's player; elsewhere the fixture's stand-in answers for it.
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CLIENT_DIR, connect, CREDS_DIR, DATA_DIR, SCRATCH, startDaemon, stopPid } from '../../visual/fixture.ts'
import { pixels } from '../../native/png.ts'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.argv[2] ?? 'video-check'), theme = process.argv[3] ?? 'dark', native = process.env.VIDEO_NATIVE === '1'
mkdirSync(out, { recursive: true })
const folder = path.join(SCRATCH, 'videos')
cpSync(process.env.VIDEO_FILES!, folder, { recursive: true })
const state = await startDaemon(true), client = await connect(state)
const project = await client.call('projects.add', { path: folder, name: 'Videos' })
const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
db.exec('PRAGMA busy_timeout = 5000')
const event = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
async function thread(title: string, ask: string, text: string) {
  const { id } = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title } as never) as { id: string }
  const turn = randomUUID(), add = (kind: string, payload: object, ago: number) => event.run(id, turn, new Date(Date.now() - ago).toISOString(), kind, JSON.stringify({ kind, ...payload }))
  add('turn_started', { message_id: randomUUID(), message: { parts: [{ type: 'text', text: ask }] } }, 60_000)
  add('assistant_message_completed', { message_id: randomUUID(), origin: { kind: 'root' }, text, thinking: null }, 20_000)
  add('turn_completed', { stop_reason: 'completed', usage: { input_tokens: 1200, output_tokens: 300 }, cost_usd: null, duration_ms: 40_000 }, 10_000)
  const { s } = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(id) as { s: number }
  db.prepare("UPDATE threads SET last_seq = ?2, status = 'idle' WHERE id = ?1").run(id, s)
  return id
}
const videos = await thread('Opening animation', 'Record the opening animation', 'The opening runs for twelve seconds and ends on the logo.\n\n![Opening animation](wide.mp4)\n\nThe phone version is cut from the same take:\n\n![Phone version](tall.mp4)')
await thread('Other takes', 'And the others?', 'Filmed on the phone:\n\n![Phone take](turned.mp4)\n\nAn older take, saved for the web:\n\n![Web take](clip.webm)\n\nThe last one is still rendering:\n\n![Final render](missing.mp4)')
db.close()

const notice = path.join(SCRATCH, 'video-notice')
rmSync(notice, { force: true })

const problems: string[] = [], began = Date.now()
const check = (ok: unknown, what: string) => { console.log(ok ? 'ok  ' : 'FAIL', what, `${((Date.now() - began) / 1000).toFixed(1)}s`); if (!ok) problems.push(what) }
async function open(threadId: string, more: Record<string, string> = {}) {
  const f = await launchFixture(path.join(import.meta.dir, 'video.fixture.ts'), { GPUIX_BACKGROUND: native ? '0' : '1', KYBERN_APPEARANCE: theme, KYBERN_OPAQUE: '1', KYBERN_WINDOW_SIZE: `${whole.width}x${whole.height}`, KYBERN_DATA_DIR: DATA_DIR, KYBERN_URL: `ws://127.0.0.1:${state.port}/ws`, KYBERN_TOKEN: state.token, KYBERN_GPUIX_THREAD: threadId, VIDEO_NOTICE: notice, KYBERN_CLIENT_CONFIG_DIR: CLIENT_DIR, KYBERN_GPUIX_CREDENTIALS_DIR: CREDS_DIR, ...more })
  pid = f.pid
  await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 40_000 })
  for (const end = Date.now() + 12_000; !await f.app.getByTestId('thread-video').count(); await Bun.sleep(100)) if (Date.now() > end) { await f.app.screenshot({ path: path.join(out, 'stuck.png') }); throw Error('The reply never showed its videos.') }
  return f
}
/** With the system's player: the window as the system shows it, not one GPUI draws for the picture, so frames that are never
 *  presented fail. Points are the window's own, at any display scale. */
const windows = native && process.platform === 'win32' ? await import('../../native/win-input.ts') : null
let pid = 0, macWindow = ''
/** The window, and the part of it the chat scrolls in. */
let whole: Box = { x: 0, y: 0, width: 1000, height: 720 }, chat = whole
type App = Awaited<ReturnType<typeof open>>['app']
type Look = { at(x: number, y: number): number[] }
async function look(app: App, name: string): Promise<Look> {
  const file = path.join(out, `${name}-${theme}.png`)
  if (windows) return windows.capture(windows.windowOf(windows.findWindow(pid)), file)
  if (native) {
    macWindow ||= Bun.spawnSync(['swift', path.join(import.meta.dir, '../tasks/round7-window-id.swift'), String(pid)]).stdout.toString().trim()
    await Bun.spawn(['/usr/sbin/screencapture', '-x', '-o', '-l', macWindow, file]).exited
  } else await app.screenshot({ path: file })
  const image = pixels(file), scale = image.w / whole.width
  return { at: (x, y) => image.at(Math.min(image.w - 1, Math.max(0, Math.round(x * scale))), Math.min(image.h - 1, Math.max(0, Math.round(y * scale)))) }
}
/** The test videos are pure colours, Kybern is greys and one calm blue. */
const vivid = (color: number[]) => Math.max(...color) - Math.min(...color) > 130
type Box = { x: number; y: number; width: number; height: number }
/** How much of a box is a video's picture, 0 to 1. */
const picture = (seen: Look, box: Box, across = 20, down = 20) => { let n = 0; for (let x = 0; x < across; x++) for (let y = 0; y < down; y++) if (vivid(seen.at(box.x + (x + 0.5) * box.width / across, box.y + (y + 0.5) * box.height / down))) n++; return n / across / down }
/** How many of 800 points in a box changed. */
const differs = (one: Look, two: Look, box: Box) => { let n = 0; for (let x = 0; x < 40; x++) for (let y = 0; y < 20; y++) { const px = box.x + (x + 0.5) * box.width / 40, py = box.y + (y + 0.5) * box.height / 20, a = one.at(px, py), b = two.at(px, py); if (a.some((v, i) => Math.abs(v - b[i]!) > 12)) n++ } return n }
/** Where the pictures in one column begin and end. */
const runs = (seen: Look, x: number) => {
  const found: [number, number][] = []
  for (let y = 0; y < whole.height; y += 0.5) if (vivid(seen.at(x, y))) { const last = found.at(-1); if (last && y - last[1] < 14) last[1] = y; else found.push([y, y]) }
  return found.filter(([from, to]) => to - from > 14)
}
const overlap = (a: Box, b: Box): Box => { const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y); return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) } }
function finish(): never {
  client.close?.()
  stopPid(state.daemonPid)
  console.log(problems.length ? `FAILED ${problems.length}` : 'PASS')
  process.exit(problems.length ? 1 : 0)
}
const until = async (what: string, test: () => Promise<boolean>, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await test().catch(() => false)) { check(true, what); return } check(false, what) }

try {
  const f = await open(videos, native ? {} : { VIDEO_OPENS_IN: '900' }), app = f.app
  // The state is in what each player shows: its marks, by reply order.
  // Without a graphics card Windows draws the window and the video through one software renderer, which can hold a query up.
  const box = async (n: number) => { for (let left = 3; ; left--) try { return (await app.getByTestId('thread-video').all())[n]!.bounds! } catch (error) { if (!left) throw error } }
  const middle = async (n: number) => { const b = await box(n); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
  const shows = async (testId: string) => await app.getByTestId(testId).count() > 0
  const expand = async () => { const b = (await app.getByTestId('thread-video-expand').all())[0]!.bounds!; return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
  const time = async () => (await app.getByTestId('video-time').textContent()).split(' / ')[0]!
  const seconds = async () => { const [m, s] = (await time()).split(':').map(Number); return m! * 60 + s! }
  const advances = async () => { const before = await seconds(); await Bun.sleep(1200); return await seconds() > before }
  const scroll = async (by: number) => { await app.mouse.wheel({ x: 700, y: 400 }, 0, by); await Bun.sleep(700) }
  /** The chat jumps to a message as it is sent, and the video is no longer in view. */
  const sending = async () => {
    await app.getByTestId(`thread-${videos}`).click()
    await until('the thread is back', async () => await app.getByTestId('thread-video').count() === 2)
    await Bun.sleep(1000)
    await scroll(900)
    await app.mouse.click(await middle(0))
    await until('it plays again', advances)
    await scroll(-60)
    check(picture(await look(app, '13-before-sending'), await box(0)) > 0.9, 'its picture is in the reply')
    await app.getByTestId('composer').fill('Thanks. Now make it a second shorter, please.')
    await app.getByTestId('composer').press('enter')
    await Bun.sleep(2500)
    // A PC with an agent signed out offers to sign it in, with a button as colourful as a video.
    if (await shows('offer-later')) { await app.getByTestId('offer-later').click(); await Bun.sleep(400) }
    // Beside the next video's thumbnail, which may still be in view and is narrower.
    const sent = await look(app, '14-sent'), next = await box(1), beside = next.x + next.width + 4
    check(picture(sent, { ...chat, x: beside, width: chat.x + chat.width - beside }, 60, 60) < 0.005, 'sending a message takes the picture away with its row')
    await scroll(900)
    await until('scrolling back brings it', async () => picture(await look(app, '15-back'), overlap(await box(0), chat)) > 0.9)
    check(!await advances(), 'and it waited meanwhile')
    await app.getByTestId('rail-settings').click()
    await app.getByTestId('settings-back').waitFor({ timeoutMs: 8000 })
    await until('Settings leaves nothing of it', async () => picture(await look(app, '16-settings'), chat, 60, 60) < 0.005)
  }
  /** Scrolls until the first video's upper edge is there. */
  const bring = async (y: number) => { for (let i = 0; i < 4; i++) { const by = y - (await box(0)).y; if (Math.abs(by) < 2) return; await scroll(by) } }
  /** What a photo does: moves with the text, ends at the chat's edges, lies under what opens over it. */
  const inTheChat = async () => {
    // Its lower edge and the upper edge of the next video's thumbnail, which GPUI draws as an image, while the chat moves.
    const right = first.x + first.width * 0.9, left = first.x + 100, gaps: number[] = [], edges: number[] = []
    // Both clear of the composer.
    await bring(chat.y - 20)
    for (let i = 0; i < 8; i++) {
      const wheel = app.mouse.wheel({ x: 700, y: 400 }, 0, i < 4 ? -45 : 45)
      const seen = await look(app, `scroll-${i}`), lower = runs(seen, right)[0], next = lower && runs(seen, left).find(([from]) => from > lower[1])
      await wheel
      if (lower && next) { gaps.push(next[0] - lower[1]); edges.push(lower[1]) }
    }
    check(gaps.length >= 5 && Math.max(...edges) - Math.min(...edges) > 40 && Math.max(...gaps) - Math.min(...gaps) <= 1, `it scrolls with the chat (at ${edges.join(', ')}; the next one ${[...new Set(gaps)].join(', ')} below)`)
    await bring(chat.y - 60)
    const high = await look(app, 'clip-top'), top = await box(0)
    check(top.y < chat.y - 20 && picture(high, { ...top, y: 0, height: chat.y - 1 }) < 0.02 && picture(high, overlap(top, chat)) > 0.7, `it ends at the chat's upper edge (${Math.round(chat.y - top.y)} points of it are above)`)
    const covered = async (name: string, what: string, testIds: string[]) => {
      await Bun.sleep(500)
      const seen = await look(app, name), video = overlap(await box(0), chat)
      const parts = await Promise.all(testIds.map(async id => overlap(await app.getByTestId(id).bounds(), video)))
      const over = parts.filter(part => part.width > 20 && part.height > 8)
      check(over.length > 0 && over.every(part => picture(seen, part) < 0.05), `${what} covers it (${over.map(part => `${Math.round(part.width)}×${Math.round(part.height)}: ${(picture(seen, part) * 100).toFixed(1)} %`).join(', ') || 'they never met'})`)
    }
    if (!await advances()) await app.mouse.click(await middle(0))
    const composer = await app.getByTestId('composer').bounds()
    await bring(composer.y - 220)
    await app.getByTestId('composer-plus').click()
    await covered('over-menu', 'a menu', ['add-files', 'add-mention', 'add-command'])
    await app.getByTestId('app-ready').press('escape')
    await Bun.sleep(300)
    await bring(chat.y + 80)
    await app.getByTestId('app-ready').press(process.platform === 'darwin' ? 'cmd-k' : 'ctrl-k')
    await app.getByTestId('palette').waitFor({ timeoutMs: 4000 })
    await covered('over-dialog', 'a dialog', ['palette'])
    await app.getByTestId('app-ready').press('escape')
    await Bun.sleep(300)
    await bring(composer.y - 300)
    writeFileSync(notice, '')
    await app.getByTestId('toast-info').waitFor({ timeoutMs: 4000 })
    await covered('over-notice', 'a notice', ['toast-info'])
    await until('it leaves again', async () => await app.getByTestId('toast-info').count() === 0, 12_000)
    await scroll(900)
  }
  await Bun.sleep(2500)
  whole = await app.getByTestId('app-ready').bounds()
  chat = await app.getByTestId('transcript').bounds()
  console.log('     window', JSON.stringify(whole), 'chat', JSON.stringify(chat))
  if (process.env.VIDEO_STEP === 'send') { await sending(); await f.close(); finish() }
  await scroll(900)
  const rest = await look(app, '1-rest'), first = await box(0)
  check(Math.abs(first.width / first.height - 16 / 9) < 0.02, `a wide video keeps its shape (${first.width}×${first.height})`)
  check(!await shows('video-controls') && await app.getByTestId('thread-video-play').count() === 2, 'at rest: a picture with ▶, no controls')
  await app.mouse.click(await middle(0))
  if (!native) { await Bun.sleep(300); await look(app, '2-opening') }
  await until('it plays in the reply', async () => await app.getByTestId('thread-video-play').count() === 1 && await advances())
  const one = await look(app, '3-playing')
  if (native) {
    // The clock alone would run over a frozen or black picture.
    await Bun.sleep(300)
    const two = await look(app, '3-later')
    const moved = differs(one, two, first)
    check(moved > 12, `the picture moves (${moved} of 800 points)`)
  }
  // The six columns of the picture: the middle value of many points, as shapes pass over them.
  const column = (seen: Look, i: number) => { const all = Array.from({ length: 41 }, (_, k) => seen.at(first.x + (i + 0.5) * first.width / 6, first.y + (k + 1) * first.height / 43)); return [0, 1, 2].map(c => all.map(p => p[c]!).sort((a, b) => a - b)[20]!) }
  const off = Math.max(...[0, 1, 2, 3, 4, 5].flatMap(i => { const a = column(rest, i), b = column(one, i); console.log('     thumbnail', a.join(' '), 'playing', b.join(' ')); return a.map((v, c) => Math.abs(v - b[c]!)) }))
  check(off <= 8, `its colours are the thumbnail's (${off} of 255 apart at most)`)
  const corner = (dx: number, dy: number) => [[first.x + dx, first.y + dy], [first.x + first.width - dx, first.y + dy], [first.x + dx, first.y + first.height - dy], [first.x + first.width - dx, first.y + first.height - dy]] as const
  check(corner(1.5, 1.5).every(([x, y]) => !vivid(one.at(x, y))) && corner(1.5, 14).slice(2).every(([x, y]) => vivid(one.at(x, y))), 'its corners are round')
  await inTheChat()
  if (!await advances()) await app.mouse.click(await middle(0))
  // Clear of the composer on a small screen.
  await scroll(-90)
  const bar = await app.getByTestId('video-scrubber').bounds()
  await app.mouse.click({ x: bar.x + bar.width * 0.6, y: bar.y + bar.height / 2 })
  await Bun.sleep(400)
  check(await seconds() >= 6 && await seconds() <= 9, `a press on the bar goes there (${await time()} of 0:12)`)
  await look(app, '4-scrubbed')
  await app.mouse.click({ x: first.x + 40, y: (await box(0)).y + (await box(0)).height - 40 })
  await until('a press on the picture pauses it', async () => !await advances() && await seconds() < 11)
  if (native) {
    const still = await look(app, 'paused')
    await app.mouse.click({ x: bar.x + bar.width * 0.3, y: bar.y + bar.height / 2 })
    await Bun.sleep(900)
    const moved = differs(still, await look(app, 'paused-moved'), overlap(await box(0), chat))
    check(moved > 12 && !await advances(), `moving a paused video shows the frame there (${moved} of 800 points)`)
  }
  console.log('     paused at', await time())
  await app.mouse.click(await expand())
  await app.getByTestId('video-viewer').waitFor({ timeoutMs: 4000 })
  // Where the reply's picture and the large one overlap there is always one of them.
  const filled = [], both = overlap(overlap(await box(0), chat), await app.getByTestId('video-viewer-frame').bounds())
  for (let i = 0; i < 4; i++) filled.push(picture(await look(app, `large-${i}`), both))
  check(Math.min(...filled) > 0.6, `it is never black on the way to the large player (${filled.map(part => Math.round(part * 100)).join(', ')} % picture)`)
  console.log('     large at', await time())
  await app.getByTestId('video-viewer').press('space')
  console.log('     then', await time())
  check(await advances(), 'Space plays it in the large player')
  await look(app, '5-large')
  await app.getByTestId('video-viewer').press('escape')
  await until('Escape closes the large player', async () => !await shows('video-viewer'))
  const returned = picture(await look(app, 'returned'), overlap(await box(0), chat))
  check(returned > 0.7, `the reply shows it at once (${Math.round(returned * 100)} % picture)`)
  check(await advances() || await seconds() === 12, 'and it carries on in the reply')
  await look(app, '6-back')
  await until('it ends', async () => await seconds() === 12, 14_000)
  await app.getByTestId('video-toggle').click()
  await until('and plays again from the start', async () => await seconds() < 4 && await advances())
  await scroll(-900)
  await look(app, '7-tall')
  await app.mouse.click(await middle(1))
  await until('another video takes over', async () => await app.getByTestId('video-controls').count() === 1 && (!native || (await app.getByTestId('video-time').textContent()).endsWith('1:15')) && await advances(), 15_000)
  await look(app, '8-tall-playing')
  if (process.env.VIDEO_STEP === 'play') { await f.close(); finish() }
  await app.getByText('Other takes').click()
  await until('a missing video says so', () => shows('thread-video-failed'))
  check(!await shows('video-controls'), 'leaving the thread ends its video')
  await Bun.sleep(2000)
  await look(app, '9-others')
  await scroll(1500)
  const turned = await box(0)
  check(turned.height > turned.width, `a video filmed upright stands upright (${turned.width}×${turned.height})`)
  await look(app, '10-upright')
  if (native) {
    const still = await look(app, '10-upright-still')
    await app.mouse.click(await middle(0))
    await until('and while it plays', advances)
    const plays = await look(app, '11-upright-playing'), at = await box(0)
    // Its left edge is coloured bands from top to bottom, and only a moving bar crosses them.
    const bands = Array.from({ length: 12 }, (_, i) => [at.x + 20, at.y + 20 + i * 25] as const).filter(([x, y]) => still.at(x, y).every((v, c) => Math.abs(v - plays.at(x, y)[c]!) <= 24)).length
    check(bands >= 9, `the same way up as its thumbnail (${bands} of 12 points)`)
  }
  if (native && process.platform === 'win32') {
    await scroll(-420)
    await app.mouse.click(await middle(1))
    // Windows Server has no WebM decoder; Windows 10 and 11 come with one.
    let plays = false
    await until('WebM plays, or offers another app', async () => await shows('thread-video-stopped') || (plays = await advances()))
    console.log(plays ? '     it plays' : '     it offers another app')
    await look(app, '12-webm')
  }
  await sending()
  await f.close()
} catch (error) { check(false, String((error as Error).stack ?? error).slice(0, 600)) }
finish()
