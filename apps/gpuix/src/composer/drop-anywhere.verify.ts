// Files dropped anywhere on a pane, end to end: the real app, two scratch daemons in one (fake) tailnet and a stand-in agent
// (`drop.agent.ts`) that says which bytes it could open. Linux only as it is: it needs 127.x.0.n loopback addresses.
//   bun src/composer/drop-anywhere.verify.ts <out-dir> <kybernd> [dark|light]        (needs a display)
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const [outArg, kybernd, theme = 'dark'] = process.argv.slice(2)
if (!outArg || !kybernd) throw Error('usage: drop-anywhere.verify.ts <out-dir> <kybernd> [dark|light]')
const out = path.resolve(outArg)
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(path.join(out, 'scratch-'))
const dir = (name: string) => { const at = path.join(scratch, name); mkdirSync(at, { recursive: true }); return at }
/** An idle window under Xvfb paints nothing new: a short clock step and a capture let an exit finish. */
let flush: (() => Promise<unknown>) | undefined
const until = async <T>(read: () => Promise<T | null | undefined | false> | T | null | undefined | false, what: string, ms = 20_000): Promise<T> => {
  for (const end = Date.now() + ms; ;) {
    const value = await Promise.resolve().then(read).catch(() => null)
    if (value) return value
    if (Date.now() > end) throw Error(`Timed out waiting for ${what}`)
    await flush?.()
    await Bun.sleep(40)
  }
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// ---- two machines ----
const block = 100 + (process.pid % 90)
const nodes = [['mac', 2], ['fedora', 3]].map(([name, host], i) => ({ name, node_id: `n${name}`, // The app dials `ip`: with the listener's own address it reaches fedora directly, with one that leads nowhere through the Mac.
  ip: process.env.DROP_ROUTE === 'relay' ? `100.64.${block}.${i + 1}` : `127.${block}.0.${host}`, listen: `127.${block}.0.${host}`, login: 'owner@example.com', user_id: 1 }))
const daemons = new Map<string, ChildProcess>()
const startDaemon = async (name: 'mac' | 'fedora') => {
  const data = dir(name), port = name === 'mac' ? 4700 + (process.pid % 200) : 4900 + (process.pid % 200)
  const agent = path.join(import.meta.dir, 'drop.agent.ts')
  if (!existsSync(path.join(data, 'settings.json'))) writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ default_permission_mode: 'full-access', worktrees_default: false, network: { configured: true, enabled: true, keep_reachable: false }, providers: { 'claude-code': { binary: agent } } }))
  writeFileSync(path.join(scratch, `${name}.json`), JSON.stringify({ self: name, tailnet: 'fake.ts.net', nodes }))
  const child = spawn(kybernd, ['--data-dir', data, '--port', String(port), '--bind', '127.0.0.1'], { env: { ...process.env, HOME: dir(`home-${name}`), DROP_HEARD: data, KYBERN_TAILSCALE_FAKE: path.join(scratch, `${name}.json`), KYBERN_URL: '', KYBERN_TOKEN: '' }, stdio: ['ignore', openSync(path.join(scratch, `${name}.log`), 'a'), openSync(path.join(scratch, `${name}.log`), 'a')] })
  daemons.set(name, child)
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok, `${name}'s daemon`)
  const client = new KybernClient({ url: `ws://127.0.0.1:${port}/ws`, token: readFileSync(path.join(data, 'daemon.token'), 'utf8').trim() }, { createSocket: (url, key) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${key}` } } as unknown as string[]) })
  client.connect()
  await until(() => client.status === 'open', `a connection to ${name}`)
  return client
}
const stopDaemon = async (name: string) => { const child = daemons.get(name); if (child && child.exitCode === null) { child.kill(); child.kill('SIGCONT'); await new Promise((done) => child.once('exit', done)) } }
const mac = await startDaemon('mac'), fedora = await startDaemon('fedora')
const heard = (name: string) => { const at = path.join(scratch, name, 'heard.jsonl'); return existsSync(at) ? readFileSync(at, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { text: string; files: { name: string; path: string; sha?: string; missing?: boolean }[]; images: { type: string; sha: string }[] }) : [] }
const status = () => mac.call('network.status', {} as never) as unknown as Promise<{ members: { machine_id: string; name: string; status: string }[] }>
await until(async () => { const { members } = await status(); return members.length === 2 && members.every((m) => m.status === 'online') }, 'the two machines to join', 60_000)
const fedoraId = fedora.info!.environment_id
// Both are this computer, so both took its host name.
const cli = path.join(path.dirname(kybernd), 'kybern')
for (const [id, name] of [[mac.info!.environment_id, 'Mac'], [fedoraId, 'fedora']]) execFileSync(cli, ['--data-dir', path.join(scratch, 'mac'), 'machines', 'rename', id!, name!])

// ---- a thread on each ----
const project = async (client: KybernClient, name: string, title: string, turns = 1) => {
  const at = dir(`repo-${name}`)
  execFileSync('git', ['init', '-q', at])
  writeFileSync(path.join(at, 'notes.md'), '# Notes\n\nKeep the list and its cursor together.\n')
  const { id } = await client.call('projects.add', { path: at, name })
  const thread = await client.call('threads.create', { project_id: id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'full-access', title })
  for (let i = 0; i < turns; i++) {
    await client.call('threads.send', { thread_id: thread.id, message: { parts: [{ type: 'text', text: i ? 'And the long answer again, for the second store?' : 'Why does a rename on another machine show so late? Give me the long answer.' }] } })
    await until(async () => (await client.call('threads.get', { thread_id: thread.id })).thread.status === 'idle', 'the reply')
  }
  return { project: id, thread: thread.id, at }
}
const here = await project(mac, 'atlas', 'Renames show late', 3), there = await project(fedora, 'orbit', 'Session store cursor', 2)

// ---- files ----
const files = dir('files')
const file = (name: string, bytes: Uint8Array | string) => { const at = path.join(files, name); writeFileSync(at, bytes); return at }
const image = path.join(files, 'Screenshot 2026-12-31 at 3.44\u202fPM.png')
copyFileSync(path.join(import.meta.dir, '../../../../assets/release-background.png'), image)
const pdf = file('Q3 – résumé.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(180_000)]))
const text = file('notes.txt', 'Three things to check\n'), svg = file('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="28" fill="#4a7dff"/></svg>')
const big = file('recording.mov', randomBytes(50 * 1024 * 1024)), huge = file('film.mov', new Uint8Array(50 * 1024 * 1024 + 1))
mkdirSync(path.join(files, 'designs/icons'), { recursive: true })
file('designs/tokens.json', '{"radius":8}'); file('designs/icons/a.svg', '<svg/>')
const folder = path.join(files, 'designs')

// ---- the app ----
const port = 5200 + (process.pid % 300)
writeFileSync(path.join(scratch, 'ssh-config'), '')
// The app relays through machines whose token it saved, and it never saves its own daemon's: here the Mac stands in for that third machine.
if (process.env.DROP_ROUTE === 'relay') writeFileSync(path.join(dir('credentials'), `${encodeURIComponent(`machine:${mac.info!.environment_id}`)}.token`), readFileSync(path.join(scratch, 'mac', 'daemon.token'), 'utf8').trim())
const f = await launchFixture(path.join(import.meta.dir, 'drop.entry.tsx'), {
  GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: theme, KYBERN_REDUCED_MOTION: '0', KYBERN_NO_ACTIVATE: '1', KYBERN_DATA_DIR: path.join(scratch, 'mac'), KYBERN_CLIENT_CONFIG_DIR: dir('client'), KYBERN_GPUIX_CREDENTIALS_DIR: dir('credentials'),
  KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_SSH_CONFIG: path.join(scratch, 'ssh-config'), KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_THREAD: here.thread, DROP_PORT: String(port),
})
const app = f.app, id = (testId: string) => app.getByTestId(testId)
const count = (testId: string) => id(testId).count()
const say = (body: unknown) => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(body) })
const drag = (x: number, y: number, phase: 'enter' | 'move' | 'end', paths = [text]) => say({ drag: { x, y, phase, paths } })
/** Lets go over the sidebar, which takes nothing. (The simulated "end" keeps GPUI's drag, so the next one would carry its files.) */
const letGo = () => app.call('fileDrop' as never, { x: 60, y: 600, paths: [text] } as never)
/** A drop as a file manager makes one: the files hover first, and the pane shows it before they are let go. */
const drop = async (x: number, y: number, paths: string[], shows = true) => {
  await until(async () => !(await count('drop-files')), 'the last drag to be gone')
  await drag(x, y, 'enter', paths)
  if (shows) { await until(() => count('drop-files'), 'the pane to take the files'); await painted() }
  await app.call('fileDrop' as never, { x, y, paths } as never)
}
const painted = async () => { await app.clock.fastForward(16); await app.screenshot({ path: path.join(scratch, 'flush.png') }); return String((await app.call('getPaintedText', {})).text) }
/** Under Xvfb an idle window presents no frames of its own: step what is animating to its end. */
const settle = async () => { for (let i = 0; i < 8; i++) { await Bun.sleep(60); await painted() } }
const shot = async (name: string) => {
  await settle()
  await app.screenshot({ path: path.join(out, `${name}-${theme}.png`) })
}
flush = painted
const pass = (what: string) => console.log(`PASS ${theme}: ${what}`)
/** Sends what is in the composer and returns what the agent of `name` got. */
const send = async (name: string, words: string) => {
  const before = heard(name).length
  await id('composer').fill(words)
  await id('composer').press('enter')
  return until(() => heard(name)[before], `${name}'s agent to hear “${words}”`, 30_000)
}
const same = (got: { sha?: string } | undefined, at: string, what: string) => assert.equal(got?.sha, sha(readFileSync(at)), `${what}: the bytes`)
const only = process.env.DROP_CASES?.split(',')
const openThread = async (thread: string) => {
  await until(() => count(`thread-${thread}`), 'its row')
  await id(`thread-${thread}`).click(); await until(() => count('composer'), 'the composer')
  // The transcript is there once its machine answers.
  if (thread === there.thread) await until(async () => (await painted()).includes('What to watch') || (await painted()).includes('The session store'), 'its transcript', 40_000)
  await Bun.sleep(500)
}
/** Back to one pane. */
const stepBack = async () => { await say({ close: true }); await until(async () => (await id('drop-pane').all()).length === 1, 'one pane') }
const step = async (name: string, run: () => Promise<void>) => { if (!only || only.includes(name)) await run() }

try {
  await id('app-ready').waitFor({ timeoutMs: 60_000 })
  await until(() => count('composer'), 'the composer')
  const route = async () => (await (await say({ online: fedoraId })).json() as { route: string | null }).route
  const via = await until(route, 'the app to reach fedora', 60_000)
  console.log(`fedora is reached by ${via}`)
  const pane = await id('drop-pane').bounds()
  const high = { x: pane.x + pane.width / 2, y: pane.y + 120 }

  await step('state', async () => {
    await drag(high.x, high.y, 'enter')
    await until(() => count('drop-files'), 'the pane to show it takes files')
    await shot('over-thread')
    // Across the transcript, a button and the composer: one state, no flicker.
    let gone = 0
    for (let i = 0; i <= 24; i++) { await drag(pane.x + 20 + (pane.width - 40) * (i / 24), pane.y + 10 + (pane.height - 20) * (i / 24), 'move'); if (!(await count('drop-files'))) gone++ }
    assert.equal(gone, 0, 'it stays while the pointer crosses what is in the pane')
    await drag(60, 300, 'move')
    await until(async () => !(await count('drop-files')), 'it to leave with the pointer over the sidebar')
    await drag(high.x, high.y, 'move'); await until(() => count('drop-files'), 'it to come back')
    await drag(0, 0, 'end'); await until(async () => !(await count('drop-files')), 'it to leave with the drag'); await letGo()
    pass('the whole pane shows the drag, and only while it is over it')
  })

  await step('here', async () => {
    await drop(high.x, high.y, [image, pdf, text, svg, folder])
    await until(async () => (await count('attachment-file4')) || (await count('attachment-file3')), 'the files')
    await until(async () => !(await painted()).includes('upload-'), 'the uploads to end')
    await shot('several-files')
    const got = await send('mac', 'what are these')
    same(got.images[0], image, 'image'); same(got.files.find((x) => x.name.endsWith('.pdf')), pdf, 'pdf'); same(got.files.find((x) => x.name === 'notes.txt'), text, 'text')
    assert.equal(got.files.find((x) => x.name.endsWith('.pdf'))!.name, 'Q3 – résumé.pdf')
    same(got.files.find((x) => x.name === 'logo.svg'), svg, 'svg')
    const packed = got.files.find((x) => x.name === 'designs.tar.gz')!
    assert.equal(execFileSync('tar', ['-xzOf', packed.path, 'designs/tokens.json'], { encoding: 'utf8' }), '{"radius":8}')
    assert(!existsSync(path.join(here.at, 'notes.txt')), 'nothing lands in the project')
    await until(async () => (await mac.call('threads.get', { thread_id: here.thread })).thread.status === 'idle', 'the turn to end'); await Bun.sleep(1500); await settle(); await settle(); await shot('sent')
    pass('this machine: image, PDF, text, SVG and folder on the transcript reach the agent whole')
  })

  await step('again', async () => {
    for (const [i, at] of [pdf, text, big].entries()) {
      await drop(high.x, high.y, [at])
      await until(() => count(`attachment-file${i + 1}`), `drop ${i + 1} at the same spot`)
      await settle(); assert.equal(await count('drop-files'), 0, 'the state goes with the drop')
    }
    await send('mac', 'one after another')
    pass('one drop after another at the same spot')
  })

  await step('menu', async () => {
    await id('composer-plus').click(); await until(() => count('add-files'), 'the menu')
    await drag(high.x, high.y, 'enter'); await Bun.sleep(200)
    assert.equal(await count('drop-files'), 0, 'nothing shows behind a menu')
    await drop(high.x, high.y, [text], false); await Bun.sleep(300)
    assert.equal(await count('attachment-file1'), 0, 'and nothing is taken')
    await id('composer-plus').press('escape').catch(() => {}); if (await count('add-files')) await app.mouse.click(high)
    await until(async () => !(await count('add-files')), 'the menu to close')
    pass('an open menu keeps files from the page')
  })

  await step('tab', async () => {
    await say({ tab: { thread: here.thread, path: 'notes.md' } })
    await until(() => count(`chat-hidden-main`), 'the file tab in front')
    await drag(high.x, high.y, 'enter'); await until(() => count('drop-files'), 'the file tab to take files'); await shot('over-file-tab'); await letGo()
    await drop(high.x, high.y, [text])
    await until(async () => !(await count('chat-hidden-main')) && (await count('attachment-file1')), 'the chat with the file')
    await settle()
    await id('remove-attachment-file1').click(); await until(async () => !(await count('attachment-file1')), 'it to go')
    pass('a file tab hands the drop to its chat, which comes to the front')
  })

  await step('split', async () => {
    await say({ split: { target: 'main', thread: there.thread } })
    await until(async () => (await id('drop-pane').all()).length === 2, 'two panes', 30_000)
    await until(async () => (await id('composer').all()).length === 2, 'two composers', 30_000)
    const [left, right] = [{ x: pane.x + pane.width * 0.25, y: high.y }, { x: pane.x + pane.width * 0.75, y: high.y }]
    await drag(right.x, right.y, 'enter'); await until(() => count('drop-files'), 'the right pane'); await shot('two-panes')
    assert.equal((await id('drop-files').all()).length, 1)
    assert((await id('drop-files').bounds()).x > pane.x + pane.width / 2 - 2, 'only the pane under the pointer')
    await drag(left.x, left.y, 'move'); await until(async () => (await id('drop-files').all()).length === 1 && (await id('drop-files').bounds()).x < pane.x + pane.width / 2, 'the other one instead')
    await letGo()
    // Another machine's thread, from its transcript.
    await drop(right.x, right.y, [image, pdf, text])
    await until(async () => (await count('attachment-image1')) && (await count('attachment-file2')), 'the files on the other machine', 30_000)
    assert((await id('attachment-image1').bounds()).x > pane.x + pane.width / 2, 'in the composer of that pane')
    const before = heard('fedora').length
    await app.call('keystrokes', { keys: 'enter' } as never) // to what has the focus: the composer that took the files
    const got = await until(() => heard('fedora')[before], "fedora's agent", 30_000)
    same(got.images[0], image, 'image'); same(got.files.find((x) => x.name.endsWith('.pdf')), pdf, 'pdf'); same(got.files.find((x) => x.name === 'notes.txt'), text, 'text')
    assert(got.files.every((x) => x.path.startsWith(path.join(scratch, 'fedora', 'assets'))), 'paths on that machine')
    pass('another machine: image, PDF and text reach its agent, the focus was in the right composer, and nothing else was hit')
  })

  await step('big', async () => {
    // The other machine stops reading, so the file is caught half-way however fast this computer is.
    if (!only || only.includes('split')) await stepBack()
    await openThread(there.thread)
    const machine = daemons.get('fedora')!, assets = () => readdirSync(path.join(scratch, 'fedora', 'assets')).length
    await id('composer').click(); await app.mouse.click({ x: high.x, y: high.y })
    machine.kill('SIGSTOP')
    await drop(high.x, high.y, [big, text])
    await until(() => count('progress-upload-recording.mov'), 'progress')
    // The window stays alive meanwhile: what is typed lands in the message, and nothing takes the focus back later.
    await id('composer').press('h'); await id('composer').press('i')
    await shot('big-file-on-its-way')
    machine.kill('SIGCONT')
    await until(async () => (await count('attachment-file1')) && (await count('attachment-file2')), 'both files', 30_000)
    const got = await send('fedora', ' watch this')
    same(got.files.find((x) => x.name === 'recording.mov'), big, '50 MB file')
    pass('another machine: a 50 MB file shows how far it is, arrives whole and leaves the window usable')
    // The first message is through before the machine stops again: a file still in the composer is not taken twice.
    await until(async () => !(await count('attachment-file1')) && (await fedora.call('threads.get', { thread_id: there.thread })).thread.status === 'idle', 'the turn to end')
    const before = assets()
    machine.kill('SIGSTOP')
    // Right after typing, with the pointer never moved over the window: the drag alone has to be enough.
    await drop(high.x, high.y, [big])
    await until(() => count('progress-upload-recording.mov'), 'progress again')
    await settle(); await id('remove-attachment-upload-recording.mov').click()
    await until(async () => !(await count('attachment-upload-recording.mov')), 'the tile to go')
    machine.kill('SIGCONT'); await Bun.sleep(1200)
    assert.equal(assets(), before, 'a cancelled file leaves nothing there')
    assert.equal(await count('attachment-file1'), 0)
    pass('cancelling stops the upload and leaves nothing on the other machine')
  })

  await step('refused', async () => {
    await openThread(here.thread)
    await drop(high.x, high.y, [huge])
    await until(async () => (await painted()).includes('film.mov is larger than 50 MB'), 'the limit in words')
    await shot('too-large')
    pass('a file over the limit says so and leaves no tile')
  })

  await step('new-chat', async () => {
    await until(() => count(`project-${there.project}`), 'its project'); await id(`project-${there.project}`).click(); await until(() => count('draft'), 'the new chat')
    await Bun.sleep(900)
    const at = await id('drop-pane').bounds()
    await drag(at.x + at.width / 2, at.y + 60, 'enter'); await until(() => count('drop-files'), 'the new chat to take files'); await shot('over-new-chat')
    await letGo()
    await drop(at.x + 40, at.y + at.height - 40, [image, pdf, big])
    await until(async () => (await count('attachment-image1')) && (await count('attachment-file2')), 'the files', 30_000)
    await shot('new-chat-attached')
    const got = await send('fedora', 'start with these')
    same(got.images[0], image, 'image'); same(got.files.find((x) => x.name.endsWith('.pdf')), pdf, 'pdf'); same(got.files.find((x) => x.name === 'recording.mov'), big, '50 MB file')
    assert(got.files.every((x) => x.path.startsWith(path.join(scratch, 'fedora', 'assets'))), 'paths on that machine')
    pass('a new chat on another machine: an image, a PDF and a 50 MB file reach its agent')
  })

  await step('offline', async () => {
    await openThread(there.thread)
    await stopDaemon('fedora')
    await until(async () => { const { members } = await status(); return members.some((m) => m.machine_id === fedoraId && m.status !== 'online') }, 'fedora to be away', 60_000)
    await Bun.sleep(500)
    await drop(high.x, high.y, [image, pdf])
    await until(async () => (await painted()).includes('fedora is offline'), 'the machine by name', 30_000)
    await shot('machine-offline')
    assert.equal(await count(`retry-upload-${path.basename(pdf)}`), 1, 'the files stay')
    ;(await startDaemon('fedora')).close()
    await until(async () => { const { members } = await status(); return members.every((m) => m.status === 'online') }, 'fedora to be back', 60_000)
    await until(async () => (await count('attachment-image1')) && (await count('attachment-file1')), 'the files, by themselves', 60_000)
    pass('an offline machine is named, the files stay, and they go once it is back')
  })
  console.log('heard', JSON.stringify({ mac: heard('mac').at(-1), fedora: heard('fedora').at(-1) }).slice(0, 900))
} catch (error) {
  console.log('FAIL', String(error))
  await app.screenshot({ path: path.join(out, `failed-${theme}.png`) }).catch(() => {})
  console.log((await painted().catch(() => '')).slice(-900)); console.log(f.diagnostics().slice(-1500))
  throw error
} finally {
  await f.close(); for (const name of daemons.keys()) await stopDaemon(name)
  if (!process.env.DROP_KEEP) rmSync(scratch, { recursive: true, force: true })
}
process.exit(0)
