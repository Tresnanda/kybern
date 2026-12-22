// A question asked with a block, end to end: the real app on a scratch daemon whose "Claude Code" is `ask.agent.ts`.
//   bun src/ui/ask.verify.ts <out-dir> <kybernd> [case,…] [dark|light]        (needs a display; see `ask.questions.ts`)
// Each case asks in a thread of its own, answers one way, and checks what the agent got back and what the transcript keeps.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { ThreadsGetResult } from '../../../../packages/kybern-client/src/types.ts'
import { launchFixture } from '../requests/harness.ts'

const [outArg, kybernd, only = '', theme = 'dark'] = process.argv.slice(2)
if (!outArg || !kybernd) throw Error('usage: ask.verify.ts <out-dir> <kybernd> [case,…] [dark|light]')
const out = path.resolve(outArg)
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(path.join(out, 'scratch-'))
const dir = (name: string) => { const at = path.join(scratch, name); mkdirSync(at, { recursive: true }); return at }
const data = dir('data'), project = dir('project'), port = 4300 + Math.floor(Math.random() * 500)
const agent = path.join(import.meta.dir, 'ask.agent.ts')
chmodSync(agent, 0o755)
writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ kybern_ui: true, default_permission_mode: 'full-access', network: { configured: true, enabled: false, keep_reachable: false }, providers: { 'claude-code': { binary: agent } } }))
writeFileSync(path.join(scratch, 'ssh-config'), '')
writeFileSync(path.join(scratch, 'tailnet.json'), JSON.stringify({ self: 'scratch', nodes: [] }))
spawnSync('git', ['init', '-q'], { cwd: project })

const env = { ...process.env, HOME: dir('home'), KYBERN_TAILSCALE_FAKE: path.join(scratch, 'tailnet.json'), KYBERN_CURSOR_AUTO_UPDATE: '0' }
let daemon: ChildProcess | null = null
const until = async <T>(read: () => Promise<T | null | undefined | false> | T | null | undefined | false, what: string, ms = 20_000): Promise<T> => {
  for (const end = Date.now() + ms; ;) {
    const value = await Promise.resolve(read()).catch(() => null)
    if (value) return value
    if (Date.now() > end) throw Error(`Timed out waiting for ${what}`)
    await Bun.sleep(60)
  }
}
const token = () => readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
const startDaemon = async () => {
  daemon = spawn(kybernd, ['--data-dir', data, '--port', String(port)], { env, stdio: 'ignore' })
  await until(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok, 'the daemon')
}
const stopDaemon = async () => { const child = daemon; daemon = null; if (child && child.exitCode === null) { child.kill(); await new Promise(done => child.once('exit', done)) } }
const connect = async () => {
  const client = new KybernClient({ url: `ws://127.0.0.1:${port}/ws`, token: token() }, { createSocket: (url, key) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${key}` } } as unknown as string[]) })
  client.connect()
  await until(() => client.status === 'open', 'a connection')
  return client
}

await startDaemon()
let client = await connect()
const { id: projectId } = await client.call('projects.add', { path: project, name: 'atlas' })
const thread = (await client.call('threads.create', { project_id: projectId, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'full-access', title: 'Pick a validation library' })).id
const read = (): Promise<ThreadsGetResult> => client.call('threads.get', { thread_id: thread })
const send = (text: string) => client.call('threads.send', { thread_id: thread, message: { parts: [{ type: 'text', text }] } })
const waiting = () => until(async () => (await read()).pending_approvals[0], 'the question')
/** What the agent was told: it repeats the tool's answer in its reply. */
const told = async (before: number, ms = 15_000) => until(async () => {
  const { thread: now, transcript } = await read()
  if (now.status === 'running' || now.status === 'awaiting-approval') return null
  return transcript.slice(before).map(entry => JSON.stringify(entry)).find(text => text.includes('The answer came back as'))
}, 'the agent to get its answer', ms)

const open = () => launchFixture(path.join(import.meta.dir, '../main.tsx'), {
  GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: theme, KYBERN_REDUCED_MOTION: '0', KYBERN_DATA_DIR: data, KYBERN_CLIENT_CONFIG_DIR: dir('client'), KYBERN_GPUIX_CREDENTIALS_DIR: dir('credentials'),
  KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_SSH_CONFIG: path.join(scratch, 'ssh-config'), KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_THREAD: thread, KYBERN_OPEN_URL_LOG: path.join(scratch, 'urls.log'),
  ...(process.env.ASK_WINDOW ? { KYBERN_WINDOW_SIZE: process.env.ASK_WINDOW } : {}),
})
let f = await open()
let a = f.app
const id = (testId: string) => a.getByTestId(testId)
const there = async (testId: string) => (await id(testId).all()).length > 0
const shot = async (name: string) => { await Bun.sleep(700); await a.screenshot({ path: path.join(out, `${name}-${theme}.png`) }) }
const type = async (text: string, enter = true) => { await id('composer').click(); await id('composer').fill(text); if (enter) await id('composer').press('enter') }

const cases: Record<string, () => Promise<void>> = {
  // A Choice in the block is the answer; the block stays with the choice marked, and there is no second bubble for it.
  async choice() {
    const before = (await read()).transcript.length
    await send('narrate ask libraries'); await waiting()
    await until(() => there('ask-block-waiting'), 'the waiting bar')
    assert(!await there('question-panel'), 'no plain card while the block takes the answer')
    await shot('choice-waiting')
    await a.getByText('A tenth of the size').click()
    await Bun.sleep(60); await a.screenshot({ path: path.join(out, `choice-tapped-${theme}.png`) })
    const answer = await told(before)
    assert.match(answer, /answered/); assert.match(answer, /valibot/)
    await until(async () => !await there('ask-block-waiting'), 'the bar to go')
    await shot('choice-answered')
  },
  // State set by the reader is what the button sends.
  async slider() {
    const before = (await read()).transcript.length
    await send('ask budget'); await waiting()
    await until(() => there('ask-block-waiting'), 'the waiting bar')
    await shot('slider-waiting')
    const track = await until(async () => (await a.getByText('Budget per day').all()).length ? a.getByText('Budget per day').bounds() : null, 'the slider')
    await a.mouse.click({ x: track.x + 20, y: track.y + 30 })
    await a.call('keyDown', { key: 'right' })
    await Bun.sleep(400); await shot('slider-moved')
    await a.getByText('Use €').click()
    const answer = await told(before)
    assert.match(answer, /budget/)
    await shot('slider-answered')
  },
  async typed() {
    const before = (await read()).transcript.length
    await send('ask libraries'); await waiting(); await until(() => there('ask-block-waiting'), 'the waiting bar')
    await type('Neither. Write the checks by hand.', false)
    await shot('typed-composer')
    await id('composer').press('enter')
    const answer = await told(before)
    assert.match(answer, /replied/); assert.match(answer, /by hand/)
    await shot('typed-answered')
  },
  async skip() {
    const before = (await read()).transcript.length
    await send('ask libraries'); await waiting(); await until(() => there('ask-block-skip'), 'Skip')
    await id('ask-block-skip').click()
    assert.match(await told(before), /skipped/)
    await shot('skip-answered')
    // Nobody waits any more, so a tap is a message that says which question it answers.
    await until(async () => (await read()).thread.status === 'idle', 'the turn to end')
    await a.getByText('A tenth of the size').click()
    await until(async () => JSON.stringify((await read()).transcript.slice(before)).includes('Noted: The user answered'), 'the late answer to reach the agent')
    await shot('skip-late')
  },
  // ↑ in the empty composer moves into the block, Esc back out, ↓ moves and Enter picks. The composer listens to the window's keys,
  // which automation does not send: `ASK_KEY` is a command that presses one ("screen-relay key --name <session>") and
  // `ASK_FRONT` one that clicks the composer ("screen-relay click --name <session> 0.45 0.83").
  async keys() {
    if (!process.env.ASK_KEY) { console.log('     skipped: set ASK_KEY'); return }
    const run = async (line: string) => { const [command, ...rest] = line.split(' '); const { status, stderr, error } = spawnSync(command!, rest); if (status !== 0) console.log('     failed:', line, error ?? String(stderr).slice(0, 200)); await Bun.sleep(300) }
    const press = (key: string) => run(`${process.env.ASK_KEY} ${key}`)
    const front = async () => { await (process.env.ASK_FRONT ? run(process.env.ASK_FRONT) : id('composer').click()) }
    const before = (await read()).transcript.length
    await send('ask libraries'); await waiting(); await until(() => there('ask-block-waiting'), 'the waiting bar')
    await front()
    await press('Up'); await shot('keys-focus')
    await press('Escape'); await shot('keys-escape')
    assert.equal((await read()).pending_approvals.length, 1, 'Esc leaves the block, not the question')
    await press('Up'); await press('Down'); await press('Return')
    const answer = await told(before)
    console.log('     the keyboard chose', /label[^a-z]+([a-z]+)/.exec(answer)?.[1])
    await shot('keys-answered')
  },
  async deadline() {
    const before = (await read()).transcript.length
    await send('ask deadline'); await waiting(); await until(() => there('ask-block-waiting'), 'the waiting bar')
    await shot('deadline-waiting')
    const answer = await told(before, 45_000)
    assert.match(answer, /auto_answered/); assert.match(answer, /valibot/)
    await shot('deadline-answered')
  },
  // Neither block can be drawn: the plain card takes the answer.
  async broken() {
    for (const name of ['broken', 'throws']) {
      const before = (await read()).transcript.length
      await send(`ask ${name}`); await waiting()
      await until(() => there('question-panel'), 'the plain card')
      assert(!await there('ask-block-waiting'))
      await shot(`${name}-card`)
      await id('question-option-1').click()
      await Bun.sleep(300)
      if ((await read()).pending_approvals.length) await a.call('keyDown', { key: 'enter' })
      assert.match(await told(before), /Sidebar/)
      await shot(`${name}-answered`)
    }
  },
  // A block with nothing to press: both are there.
  async silent() {
    const before = (await read()).transcript.length
    await send('ask silent'); await waiting()
    await until(() => there('question-panel'), 'the plain card')
    await shot('silent-both')
    await client.call('approvals.respond', { approval_id: (await read()).pending_approvals[0]!.id, decision: 'submit', response: { answers: { 'Which layout should I build?': 'Tabs' } } })
    assert.match(await told(before), /Tabs/)
    await shot('silent-answered')
  },
  // Out of view: a stub above the composer says what waits, and brings it back.
  async stub() {
    const before = (await read()).transcript.length
    await send('ask libraries'); await waiting(); await until(() => there('ask-block-waiting'), 'the waiting bar')
    const at = await id('ask-block-waiting').bounds()
    await a.mouse.wheel({ x: at.x + 100, y: 300 }, 0, 2500)
    await shot('stub')
    assert(await there('visual-answer-stub'), 'the stub is up')
    await id('visual-answer-show').click()
    await Bun.sleep(900); await shot('stub-shown')
    await id('ask-block-skip').click()
    await told(before)
  },
  // The daemon goes away while the question waits: the turn ends with it, and nothing keeps waiting for an answer.
  async restart() {
    await send('ask libraries'); await waiting(); await until(() => there('ask-block-waiting'), 'the waiting bar')
    client.close(); await stopDaemon(); await startDaemon(); client = await connect()
    const { pending_approvals: left, thread: now } = await read()
    console.log('after a restart:', now.status, left.length, 'waiting')
    await Bun.sleep(2500); await shot('restart')
    if (!left.length) assert(!await there('ask-block-waiting'), 'no dead question')
  },
  // The app opened again: what was chosen comes from the transcript alone.
  async reopen() {
    const before = (await read()).transcript.length
    await send('ask libraries'); await waiting(); await until(() => there('ask-block-waiting'), 'the waiting bar')
    await a.getByText('JSON Schema, no inference').click()
    assert.match(await told(before), /ajv/)
    await f.close(); f = await open(); a = f.app
    await until(() => there('ask-block'), 'the answered block', 40_000)
    assert(!await there('ask-block-waiting'))
    await Bun.sleep(1500); await shot('reopen')
  },
}
let failed = 0
try {
  await id('composer').waitFor({ timeoutMs: 60_000 })
  await Bun.sleep(2500)
  await shot('start')
  for (const name of only ? only.split(',') : Object.keys(cases)) {
    try { await cases[name]!(); console.log('ok  ', name) } catch (error) {
      failed++; console.log('FAIL', name, error instanceof Error ? error.message : error)
      await a.screenshot({ path: path.join(out, `${name}-${theme}-FAILED.png`) }).catch(() => {})
      for (const left of (await read().catch(() => null))?.pending_approvals ?? []) await client.call('approvals.respond', { approval_id: left.id, decision: 'deny' }).catch(() => {})
      await Bun.sleep(1500)
    }
  }
} finally { if (failed) console.log(f.diagnostics().slice(-1500)); await f.close(); client.close(); await stopDaemon(); if (!process.env.ASK_KEEP) rmSync(scratch, { recursive: true, force: true }) }
process.exit(failed ? 1 : 0)
