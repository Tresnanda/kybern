// A reply's videos, driven in a real window: the thumbnail, play, pause, scrub, the large player, one at a time, a missing
// file. Its own scratch daemon and thread. `VIDEO_FILES` is a folder with `wide.mp4`, `tall.mp4`,
// `clip.webm` and `turned.mp4` (filmed on a phone held upright: its picture is stored on its side).
//   VIDEO_FILES=<dir> KYBERND=<kybernd> VISUAL_SCRATCH=<…/gpuix-scratch/video> bun src/transcript/video.check.ts <out> [dark|light]
// `VIDEO_STEP=send` only sends a message while one plays. `VIDEO_RELAY=1` brings them as another machine's come.
// On macOS and Windows `VIDEO_NATIVE=1` plays with the system's player; elsewhere the fixture's stand-in answers for it.
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { CLIENT_DIR, connect, CREDS_DIR, DATA_DIR, SCRATCH, startDaemon, stopPid } from '../../visual/fixture.ts'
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

const places = path.join(SCRATCH, 'video-places.jsonl')
rmSync(places, { force: true })
/** Where the player was last put, null where it was taken away. */
const placed = () => existsSync(places) ? (JSON.parse(readFileSync(places, 'utf8').trim().split('\n').pop()!) as { at: { y: number; height: number } | null }).at : null

const problems: string[] = [], began = Date.now()
const check = (ok: unknown, what: string) => { console.log(ok ? 'ok  ' : 'FAIL', what, `${((Date.now() - began) / 1000).toFixed(1)}s`); if (!ok) problems.push(what) }
async function open(threadId: string, more: Record<string, string> = {}) {
  const f = await launchFixture(path.join(import.meta.dir, 'video.fixture.ts'), { GPUIX_BACKGROUND: native ? '0' : '1', KYBERN_APPEARANCE: theme, KYBERN_OPAQUE: '1', KYBERN_DATA_DIR: DATA_DIR, KYBERN_URL: `ws://127.0.0.1:${state.port}/ws`, KYBERN_TOKEN: state.token, KYBERN_GPUIX_THREAD: threadId, VIDEO_PLACES: places, KYBERN_CLIENT_CONFIG_DIR: CLIENT_DIR, KYBERN_GPUIX_CREDENTIALS_DIR: CREDS_DIR, ...more })
  pid = f.pid
  await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 40_000 })
  for (const end = Date.now() + 12_000; !await f.app.getByTestId('thread-video').count(); await Bun.sleep(100)) if (Date.now() > end) { await f.app.screenshot({ path: path.join(out, 'stuck.png') }); throw Error('The reply never showed its videos.') }
  return f
}
/** What is on screen: the window's own picture has no native video in it, so with one Windows composes the window alone (nothing
 *  else on the desktop is saved) and a Mac gives the whole screen. */
const windows = native && process.platform === 'win32' ? await import('../../native/win-input.ts') : null
let pid = 0
const compose = (name: string) => windows!.capture(windows!.windowOf(windows!.findWindow(pid)), path.join(out, `${name}-${theme}.png`))
const shoot = async (app: Awaited<ReturnType<typeof open>>['app'], name: string) => {
  const file = path.join(out, `${name}-${theme}.png`)
  if (windows) compose(name)
  else if (native) Bun.spawnSync(['/usr/sbin/screencapture', '-x', file])
  else await app.screenshot({ path: file })
}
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
  const runs = async () => { const before = await seconds(); await Bun.sleep(1200); return await seconds() > before }
  const scroll = async (by: number) => { await app.mouse.wheel({ x: 700, y: 400 }, 0, by); await Bun.sleep(700) }
  /** The chat jumps to a message as it is sent, and the video is no longer in view. */
  const sending = async () => {
    await app.getByTestId(`thread-${videos}`).click()
    await until('the thread is back', async () => await app.getByTestId('thread-video').count() === 2)
    await Bun.sleep(1000)
    await scroll(900)
    await app.mouse.click(await middle(0))
    await until('it plays again', runs)
    await scroll(-60)
    check(!native || !!placed(), 'the player is over its picture')
    await shoot(app, '13-before-sending')
    await app.getByTestId('composer').fill('Thanks. Now make it a second shorter, please.')
    await app.getByTestId('composer').press('enter')
    await Bun.sleep(2500)
    await shoot(app, '14-sent')
    check(!placed(), 'sending a message takes the player away with its row')
    await scroll(900)
    await until('scrolling back brings it', async () => { const at = placed(), b = await box(0); return !!at && Math.abs(at.y + at.height - b.y - b.height) < 2 })
    await shoot(app, '15-back')
    await app.getByTestId('rail-settings').click()
    await app.getByTestId('settings-back').waitFor({ timeoutMs: 8000 })
    check(!native || !placed(), 'Settings closes it')
  }
  await Bun.sleep(2500)
  if (process.env.VIDEO_STEP === 'send') { await sending(); await f.close(); finish() }
  await scroll(900)
  await shoot(app, '1-rest')
  const first = await box(0)
  check(Math.abs(first.width / first.height - 16 / 9) < 0.02, `a wide video keeps its shape (${first.width}×${first.height})`)
  check(!await shows('video-controls') && await app.getByTestId('thread-video-play').count() === 2, 'at rest: a picture with ▶, no controls')
  await app.mouse.click(await middle(0))
  if (!native) { await Bun.sleep(300); await shoot(app, '2-opening') }
  await until('it plays in the reply', async () => await app.getByTestId('thread-video-play').count() === 1 && await runs())
  await shoot(app, '3-playing')
  if (windows) {
    // The clock alone would run over a frozen or black picture.
    const at = await box(0), one = compose('3-playing'); await Bun.sleep(600); const two = compose('3-later')
    let moved = 0
    for (let x = 0; x < 20; x++) for (let y = 0; y < 10; y++) { const px = at.x + (x + 0.5) * at.width / 20, py = at.y + (y + 0.5) * at.height / 10, a = one.at(px, py), b = two.at(px, py); if (a.some((v, i) => Math.abs(v - b[i]!) > 12)) moved++ }
    check(moved > 20, `the picture moves (${moved} of 200 points in 0.6 s)`)
  }
  // Clear of the composer on a small screen.
  await scroll(-90)
  const bar = await app.getByTestId('video-scrubber').bounds()
  await app.mouse.click({ x: bar.x + bar.width * 0.6, y: bar.y + bar.height / 2 })
  await Bun.sleep(400)
  check(await seconds() >= 6 && await seconds() <= 9, `a press on the bar goes there (${await time()} of 0:12)`)
  await shoot(app, '4-scrubbed')
  await app.mouse.click({ x: first.x + 40, y: (await box(0)).y + (await box(0)).height - 40 })
  await until('a press on the picture pauses it', async () => !await runs() && await seconds() < 11)
  console.log('     paused at', await time())
  await app.mouse.click(await expand())
  await app.getByTestId('video-viewer').waitFor({ timeoutMs: 4000 })
  console.log('     large at', await time())
  await app.getByTestId('video-viewer').press('space')
  console.log('     then', await time())
  check(await runs(), 'Space plays it in the large player')
  await shoot(app, '5-large')
  await app.getByTestId('video-viewer').press('escape')
  await until('Escape closes the large player', async () => !await shows('video-viewer'))
  check(await runs() || await seconds() === 12, 'and it carries on in the reply')
  await shoot(app, '6-back')
  await until('it ends', async () => await seconds() === 12, 14_000)
  await app.getByTestId('video-toggle').click()
  await until('and plays again from the start', async () => await seconds() < 4 && await runs())
  await scroll(-900)
  await shoot(app, '7-tall')
  await app.mouse.click(await middle(1))
  await until('another video takes over', async () => await app.getByTestId('video-controls').count() === 1 && (!native || (await app.getByTestId('video-time').textContent()).endsWith('1:15')) && await runs(), 15_000)
  await shoot(app, '8-tall-playing')
  await app.getByText('Other takes').click()
  await until('a missing video says so', () => shows('thread-video-failed'))
  check(!await shows('video-controls'), 'leaving the thread ends its video')
  await Bun.sleep(2000)
  await shoot(app, '9-others')
  await scroll(1500)
  const turned = await box(0)
  check(turned.height > turned.width, `a video filmed upright stands upright (${turned.width}×${turned.height})`)
  await shoot(app, '10-upright')
  if (native) {
    await app.mouse.click(await middle(0))
    await until('and while it plays', runs)
    await shoot(app, '11-upright-playing')
  }
  if (native && process.platform === 'win32') {
    await scroll(-420)
    await app.mouse.click(await middle(1))
    // Windows Server has no WebM decoder; Windows 10 and 11 come with one.
    let plays = false
    await until('WebM plays, or offers another app', async () => await shows('thread-video-stopped') || (plays = await runs()))
    console.log(plays ? '     it plays' : '     it offers another app')
    await shoot(app, '12-webm')
  }
  await sending()
  await f.close()
} catch (error) { check(false, String((error as Error).stack ?? error).slice(0, 600)) }
finish()
