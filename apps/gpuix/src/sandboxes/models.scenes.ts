// The scenes of `sandboxes.shots.ts` for the model picker of a thread that runs in a sandbox, on a computer with several
// accounts, Antigravity, Grok Build and pi not installed (`SANDBOX_HOME=busy`): the agents a sandbox runs, one each, the mark on
// the ones without a sign-in, the sign-in when the message goes, and the computer's choice coming back.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { launchFixture } from '../requests/harness.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; type: (id: string, text: string) => Promise<void>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

const BUSY = { SANDBOX_DEMO: 'used', SANDBOX_HOME: 'busy' }

/** The Run on picker is there once the model chip has moved it over. */
async function runOn({ a, click }: Tools) {
  await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
  await a.getByTestId('machine-picker').waitFor({ timeoutMs: 15_000 })
  const place = async () => JSON.stringify(await a.getByTestId('machine-picker').bounds())
  for (let last = ''; last !== (last = await place());) await Bun.sleep(150)
  await click('machine-picker')
  await a.getByTestId('machine-picker-menu').waitFor({ timeoutMs: 15_000 })
}

async function toSandbox(tools: Tools, service = 'boat', size = 'm') {
  await runOn(tools)
  await tools.click(`place-${service}`)
  await Bun.sleep(400)
  await tools.click(`sandbox-new-${service}-${size}`)
  await tools.gone('machine-picker-menu')
}

async function toComputer(tools: Tools) {
  await runOn(tools)
  // With one computer its row in the rail chooses it.
  await tools.click('place-machines')
  await Bun.sleep(400)
  if (await tools.a.getByTestId('machine-only').count()) await tools.click('machine-only')
  await tools.gone('machine-picker-menu')
}

const painted = async (a: App) => String((await a.call('getPaintedText', {})).text)

const tabs = async (a: App) => {
  const out: string[] = []
  for (const id of ['claude-code:default', 'claude-code:beme', 'codex:default', 'codex:work', 'cursor:default', 'opencode:default', 'pi:default', 'antigravity:default', 'grok-build:default'])
    if (await a.getByTestId(`model-tab-${id}`).count()) out.push(id)
  return out
}

export const modelScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => ({
  /** The computer's picker, as it always was: its accounts, Grok Build, pi not installed. */
  'model-computer': (theme) => run(theme, BUSY, async (tools) => {
    const { a, click, shot } = tools
    await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
    await click('model-picker')
    await a.getByTestId('model-tabs').waitFor()
    assert.ok((await tabs(a)).includes('claude-code:beme'), 'the computer lists its accounts')
    await shot('model-computer')
  }),
  /** A new sandbox: each agent it runs once, the ones without a sign-in marked; choosing one asks for its sign-in at Send. */
  'model-sandbox': (theme) => run(theme, BUSY, async (tools) => {
    const { a, click, shot } = tools
    await toSandbox(tools)
    await click('model-picker')
    await a.getByTestId('model-tabs').waitFor()
    await shot('model-sandbox')
    assert.deepEqual(await tabs(a), ['claude-code:default', 'codex:default', 'cursor:default', 'opencode:default', 'pi:default'])
    assert.equal(await a.getByTestId('model-tab-pi:default-signin').count(), 1, 'pi waits for a sign-in')
    assert.equal(await a.getByTestId('model-tab-codex:default-signin').count(), 0)
    // The sandbox's own list of Codex models.
    await click('model-tab-codex:default')
    await a.getByTestId('model-row-gpt-5.6-codex').waitFor()
    await shot('model-sandbox-codex')
    await click('model-tab-pi:default')
    await a.getByTestId('model-row-default').waitFor()
    await shot('model-sandbox-signed-out')
    await a.call('keystrokes', { keys: 'escape' })
    await a.getByTestId('composer').fill('Move the image pipeline to workers')
    await a.getByTestId('composer').press('enter')
    await a.getByTestId('sandbox-sign-in').waitFor({ timeoutMs: 8000 })
    await shot('model-sandbox-send')
    await a.call('keystrokes', { keys: 'escape' })
    await tools.gone('sandbox-sign-in')
    assert.match(await painted(a), /image pipeline/, 'the message stays')
    // Back on the computer: its agent and account, as they were.
    await toComputer(tools)
    assert.match(await a.getByTestId('model-label').textContent(), /Claude Opus 5\.6/)
    await click('model-picker')
    await a.getByTestId('model-tabs').waitFor()
    assert.ok((await tabs(a)).includes('grok-build:default'))
  }),
  /** Claude Code is signed in at instabox and in Kybern: a row for each. The one the settings use is chosen, and another one
   *  goes with this thread only, with its own models. */
  'model-two-sign-ins': (theme) => {
    const sent = path.join(mkdtempSync(path.join(tmpdir(), 'gpuix-sign-in-')), 'sent.json')
    return run(theme, { ...BUSY, SANDBOX_AT: 'two', SANDBOX_SENT: sent }, async (tools) => {
      const { a, click, shot } = tools
      await toSandbox(tools, 'instabox', '2x4')
      await click('model-picker')
      await a.getByTestId('model-tabs').waitFor()
      const row = (from: string) => a.getByTestId(`model-tab-claude-code:default:${from}`)
      assert.equal(await row('service').count(), 1)
      assert.equal(await row('kybern').count(), 1)
      assert.equal(await a.getByTestId('model-tab-codex:default').count(), 1, 'one sign-in, one row')
      await a.getByTestId('model-row-claude-opus-5-6').waitFor()
      await shot('model-two-sign-ins')
      await click('model-tab-claude-code:default:kybern')
      await tools.gone('model-row-claude-opus-5-6')
      await shot('model-two-sign-ins-kybern')
      await row('service').hover()
      await Bun.sleep(700)
      await shot('model-two-sign-ins-hint')
      await a.call('keystrokes', { keys: 'escape' })
      await a.getByTestId('composer').fill('Move the image pipeline to workers')
      await a.getByTestId('composer').press('enter')
      const until = Date.now() + 8000
      while (!existsSync(sent)) { assert.ok(Date.now() < until, 'the thread is made'); await Bun.sleep(50) }
      assert.equal(JSON.parse(readFileSync(sent, 'utf8')).sandbox.sign_in, 'kybern')
    })
  },
  /** One sign-in, or a daemon that knows no choice: one row, as ever. */
  'model-one-sign-in': (theme) => run(theme, { ...BUSY, SANDBOX_AT: 'two', SANDBOX_OLD: '1' }, async (tools) => {
    const { a, click, shot } = tools
    await toSandbox(tools, 'instabox', '2x4')
    await click('model-picker')
    await a.getByTestId('model-tab-claude-code:default').waitFor()
    await shot('model-one-sign-in')
  }),
  /** A thread that Studio PC keeps, started with Kybern's sign-in: the row says whose it is. */
  'model-sign-in-owner': (theme) => run(theme, { ...BUSY, SANDBOX_AT: 'two', SANDBOX_THREAD: 'done', SANDBOX_CHOSEN: 'kybern', SANDBOX_OWNER: 'studio', SANDBOX_OFF: '1' }, async ({ a, click, shot }) => {
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
    await click('model-picker')
    await a.getByTestId('model-tab-claude-code:default:kybern').waitFor({ timeoutMs: 15_000 })
    await shot('model-sign-in-owner')
  }),
  /** A thread already in a sandbox keeps its agent: the sandbox's others are there, dimmed, for a new thread. */
  'model-sandbox-thread': (theme) => run(theme, { ...BUSY, SANDBOX_THREAD: 'asleep' }, async (tools) => {
    const { a, click, shot } = tools
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
    await click('model-picker')
    await a.getByTestId('model-tabs').waitFor()
    await shot('model-sandbox-thread')
    assert.deepEqual(await tabs(a), ['claude-code:default', 'codex:default', 'cursor:default', 'opencode:default', 'pi:default'])
  }),
  /** The same thread kept by Studio PC, from a computer without sandboxes: Studio PC's sandbox runs it, so its agents are offered. */
  'model-sandbox-thread-owner': (theme) => run(theme, { ...BUSY, SANDBOX_THREAD: 'asleep', SANDBOX_OWNER: 'studio', SANDBOX_OFF: '1' }, async (tools) => {
    const { a, click, shot } = tools
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
    await click('model-picker')
    await a.getByTestId('model-tabs').waitFor()
    const want = ['claude-code:default', 'codex:default', 'cursor:default', 'opencode:default', 'pi:default']
    // Studio PC's sign-ins arrive after the thread opens.
    for (let tries = 0; tries < 40 && JSON.stringify(await tabs(a)) !== JSON.stringify(want); tries++) await Bun.sleep(150)
    await shot('model-sandbox-thread-owner')
    assert.deepEqual(await tabs(a), want)
  }),
  /** Grok Build can't run in a sandbox: the thread gets the agent last used there, and Grok Build is back on the computer. */
  'model-sandbox-fallback': (theme) => run(theme, { ...BUSY, SANDBOX_AGENT: 'grok-build' }, async (tools) => {
    const { a, click, shot } = tools
    await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('composer').fill('Port the settings page')
    await toSandbox(tools)
    assert.match(await a.getByTestId('model-label').textContent(), /Claude Opus 5\.6/)
    await shot('model-sandbox-fallback')
    await toComputer(tools)
    assert.match(await a.getByTestId('model-label').textContent(), /Grok Build 2/)
    assert.match(await painted(a), /settings page/, 'the message stays')
  }),
})
