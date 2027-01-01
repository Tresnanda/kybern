// The scenes of `sandboxes.shots.ts` for whose sign-in an agent uses: the rows and their choice in Settings, a pasted token, the
// second setup step when the person signed in at the service, and a reply that stopped because that sign-in ended.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { launchFixture } from '../requests/harness.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; type: (id: string, text: string) => Promise<void>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

async function until(what: string, ok: () => Promise<boolean> | boolean) {
  const end = Date.now() + 8000
  while (!(await ok())) { assert.ok(Date.now() < end, what); await Bun.sleep(50) }
}
/** A click can miss a tab while Settings still comes in, so it is repeated until the page is there. */
const settings = async ({ click, a }: Tools) => {
  await click('rail-settings')
  await until('Settings → Sandboxes opens', async () => {
    if (await a.getByTestId('sandbox-agent-claude-code').count()) return true
    await click('settings-tab-sandboxes')
    await Bun.sleep(250)
    return false
  })
}

/** An agent that isn't set up yet is under Add agent; one whose sign-in ended keeps its button. */
export const openSignIn = async ({ a, click }: Pick<Tools, 'a' | 'click'>, agent: string) => {
  if (await a.getByTestId(`sandbox-agent-${agent}-sign-in`).count()) return click(`sandbox-agent-${agent}-sign-in`)
  await click('sandbox-agents-add')
  await click(`sandbox-agent-${agent}-add`)
}

export const signInScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => ({
  /** Every way a row can read, and the choice in its menu. */
  'sign-ins': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_AT: 'both' }, async (tools) => {
    const { a, click, shot, text } = tools
    await settings(tools)
    assert.match(await text('sandbox-agent-claude-code'), /Signed in at Boat, otherwise your Claude subscription/)
    assert.match(await text('sandbox-agents-note'), /variables and GitHub login of your Boat account/)
    await shot('sign-ins')
    await click('sandbox-agent-claude-code-menu')
    await a.getByTestId('sandbox-agent-claude-code-kybern').waitFor()
    await shot('sign-ins-menu')
    await click('sandbox-agent-claude-code-kybern')
    await until('Kybern’s is used', async () => !/Boat/.test(await text('sandbox-agent-claude-code')))
    await shot('sign-ins-kybern')
  }),
  /** Signed in at the service only: nothing asks for more, and there is no choice that would change nothing. */
  'sign-ins-boat': (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_AT: 'boat' }, async (tools) => {
    const { a, click, shot } = tools
    await settings(tools)
    assert.equal(await a.getByTestId('sandbox-agent-claude-code-sign-in').count(), 0)
    await click('sandbox-agent-claude-code-menu')
    await a.getByTestId('sandbox-agent-claude-code-also').waitFor()
    assert.equal(await a.getByTestId('sandbox-agent-claude-code-kybern').count(), 0)
    await shot('sign-ins-boat')
  }),
  /** GitHub off keeps Boat's out, and says so. */
  'sign-ins-github-off': (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_AT: 'boat', SANDBOX_GITHUB: 'off' }, async (tools) => {
    const { a, click, shot, text } = tools
    await settings(tools)
    assert.match(await text('sandbox-agents-note'), /aren’t used while GitHub is off/)
    await a.getByTestId('sandbox-agent-claude-code-sign-in').waitFor()
    await shot('sign-ins-github-off')
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -2000)
    await Bun.sleep(300)
    await click('sandbox-github-switch')
    await a.mouse.wheel({ x: 700, y: 400 }, 0, 2000)
    await until('the rows follow the switch', async () => /Signed in at Boat/.test(await text('sandbox-agent-claude-code')))
  }),
  /** The quiet second way in the Claude sheet: one field for a token or a key, and back. */
  token: (theme) => run(theme, { SANDBOX_DEMO: 'service' }, async (tools) => {
    const { a, click, shot, text, type, gone } = tools
    await settings(tools)
    await openSignIn(tools, 'claude-code')
    await click('sandbox-sign-in-paste-key')
    await a.getByTestId('sandbox-agent-key-field').waitFor()
    await shot('token')
    await click('sandbox-agent-key-browser')
    await a.getByTestId('sandbox-sign-in-start').waitFor()
    await click('sandbox-sign-in-paste-key')
    await type('sandbox-agent-key-field', 'sk-ant-oat01-cut')
    await click('sandbox-agent-key-save')
    assert.match(await text('sandbox-agent-key-problem'), /whole Claude token/)
    await shot('token-cut')
    await type('sandbox-agent-key-field', 'sk-ant-oat01-made-up-for-this-picture')
    await click('sandbox-agent-key-save')
    await gone('sandbox-sign-in')
    assert.match(await text('sandbox-agent-claude-code'), /Claude subscription$/)
    await shot('token-saved')
  }),
  /** Antigravity with Google: the page, a refused code, which needs the new page, and the account in its row. */
  google: (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_AGY: 'google' }, async (tools) => {
    const { a, click, shot, text, type, gone } = tools
    await settings(tools)
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -2000)
    await Bun.sleep(300)
    await shot('google-signed-out')
    await openSignIn(tools, 'antigravity')
    await a.getByTestId('sandbox-sign-in-start').waitFor()
    assert.match(await text('sandbox-sign-in-start'), /Sign in with Google/)
    await shot('google-both-ways')
    await click('sandbox-sign-in-paste-key')
    await a.getByTestId('sandbox-agent-key-field').waitFor()
    await shot('google-key')
    await click('sandbox-agent-key-browser')
    await click('sandbox-sign-in-start')
    await a.getByTestId('sandbox-sign-in-code').waitFor()
    await shot('google-waiting')
    await type('sandbox-sign-in-code', 'wrong')
    await click('sandbox-sign-in-send')
    await a.getByText('That code didn’t work. Get a new one from the page.').waitFor({ timeoutMs: 8000 })
    await shot('google-wrong-code')
    await click('sandbox-sign-in-reopen')
    await type('sandbox-sign-in-code', 'right')
    await click('sandbox-sign-in-send')
    await gone('sandbox-sign-in')
    assert.match(await text('sandbox-agent-antigravity'), /sam@acme\.example$/)
    await click('sandbox-agent-antigravity-menu')
    await a.getByTestId('sandbox-agent-antigravity-remove').waitFor()
    await shot('google-signed-in')
  }),
  'google-plans': (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_AGY: 'plans' }, async (tools) => {
    const { a, click, shot, type, gone } = tools
    await settings(tools)
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -2000)
    await Bun.sleep(300)
    await openSignIn(tools, 'antigravity')
    await click('sandbox-sign-in-start')
    await type('sandbox-sign-in-code', 'right')
    await click('sandbox-sign-in-send')
    await click('sandbox-plan-1')
    await shot('google-plans')
    await click('sandbox-plan-use')
    await gone('sandbox-plan')
  }),
  /** Without the program the main button gets it, and an older daemon offers the key as before. */
  'google-missing': (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_AGY: 'missing' }, async (tools) => {
    const { a, click, shot, text } = tools
    await settings(tools)
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -2000)
    await Bun.sleep(300)
    await openSignIn(tools, 'antigravity')
    await click('sandbox-sign-in-start')
    await a.getByTestId('sandbox-sign-in-setup').waitFor({ timeoutMs: 8000 })
    assert.match(await text('sandbox-sign-in-setup'), /Install Antigravity/)
    await shot('google-missing')
  }),
  'google-old-daemon': (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_AGY: 'old' }, async (tools) => {
    const { a, click, text } = tools
    await settings(tools)
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -2000)
    await Bun.sleep(300)
    await openSignIn(tools, 'antigravity')
    await a.getByTestId('sandbox-agent-key-field').waitFor()
    assert.equal(await a.getByTestId('sandbox-agent-key-browser').count(), 0)
  }),
  /** Codex: an account of this computer, or the other way an API key, and back. */
  'codex-key': (theme) => run(theme, { SANDBOX_DEMO: 'service' }, async (tools) => {
    const { a, click, shot, text, type, gone } = tools
    await settings(tools)
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -500)
    await Bun.sleep(300)
    await openSignIn(tools, 'codex')
    await a.getByTestId('sandbox-account-save').waitFor()
    await shot('codex-account')
    await click('sandbox-account-key')
    await a.getByTestId('sandbox-agent-key-field').waitFor()
    await shot('codex-key')
    await click('sandbox-agent-key-account')
    await click('sandbox-account-key')
    await type('sandbox-agent-key-field', 'sk-made-up-for-this-picture')
    await click('sandbox-agent-key-save')
    await gone('sandbox-agent-key')
    assert.match(await text('sandbox-agent-codex'), /API key$/)
  }),
  /** The second step is done by itself. */
  'setup-boat': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_AT: 'boat', SANDBOX_CONNECTED: 'no' }, async ({ a, page, click, shot, text, type }) => {
    await page('rail-sandboxes')
    await click('sandbox-connect-boat')
    await type('sandbox-connect-field', 'boat_made_up')
    await click('sandbox-connect-save')
    await a.getByTestId('sandboxes-start').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-step-agent'), /at Boat/)
    await shot('setup-signed-in-at-boat')
  }),
  /** It can't be known: the person goes on, or signs in here. */
  'setup-unknown': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_AT: 'instabox', SANDBOX_CONNECTED: 'no' }, async ({ a, page, click, shot, text }) => {
    await page('rail-sandboxes')
    await click('sandbox-connect-instabox')
    await click('sandbox-connect-key')
    await a.getByTestId('sandbox-connect-field').fill('ibk_made_up')
    await click('sandbox-connect-save')
    assert.match(await text('sandbox-step-agent-note'), /you can go on/)
    await a.getByTestId('sandboxes-start').waitFor()
    await shot('setup-may-be-signed-in')
  }),
  'setup-unknown-dialog': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_AT: 'instabox', SANDBOX_CONNECTED: 'no' }, async ({ a, click, shot }) => {
    await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('composer').fill('Move the image pipeline to workers')
    await click('machine-picker')
    await click('sandbox-setup')
    await click('sandbox-connect-instabox')
    await click('sandbox-connect-key')
    await a.getByTestId('sandbox-connect-field').fill('ibk_made_up')
    await click('sandbox-connect-save')
    await a.getByTestId('sandbox-setup-continue').waitFor({ timeoutMs: 15_000 })
    await shot('setup-may-be-signed-in-dialog')
  }),
  'setup-github-off': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_AT: 'boat', SANDBOX_GITHUB: 'off' }, async ({ a, page, shot, click, text }) => {
    await page('rail-sandboxes')
    assert.match(await text('sandbox-step-agent-note'), /aren’t used while GitHub is off/)
    await shot('setup-github-off')
    await click('sandbox-setup-github')
    await a.getByTestId('sandboxes-start').waitFor({ timeoutMs: 15_000 })
    await shot('setup-github-on')
  }),
  /** One tap: Kybern's from now on, and the message again. */
  'sign-in-ended': async (theme) => {
    const sent = path.join(tmpdir(), `again-${theme}.json`)
    rmSync(sent, { force: true })
    await run(theme, { SANDBOX_DEMO: 'used', SANDBOX_AT: 'both', SANDBOX_THREAD: 'ended', SANDBOX_SENT: sent }, async ({ a, shot }) => {
      await a.getByText('Use Kybern\'s sign-in').waitFor({ timeoutMs: 15_000 })
      await Bun.sleep(600)
      await shot('thread-sign-in-ended')
      await a.getByText('Use Kybern\'s sign-in').click()
      await until('the message goes again', () => existsSync(sent))
      const { prefer, text } = JSON.parse(readFileSync(sent, 'utf8')) as { prefer: string; text: string }
      assert.deepEqual([prefer, text], ['kybern', 'Paginate the order history'], 'chosen first, then sent')
      assert.equal(await a.getByTestId('sandbox-sign-in').count(), 0, 'no sheet')
    })
    rmSync(sent, { force: true })
  },
  /** The thread is Studio PC's: its sign-in sheet reads and saves Studio PC's sign-ins, never this computer's. */
  'sign-in-owner': async (theme) => {
    const signed = path.join(tmpdir(), `signed-${theme}.json`)
    rmSync(signed, { force: true })
    await run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'ended', SANDBOX_ENDED: 'cursor', SANDBOX_OWNER: 'studio', SANDBOX_OFF: '1', SANDBOX_SIGNED: signed }, async ({ a, shot, type, click }) => {
      await a.getByText('Grok Build is signed out in sandboxes').waitFor({ timeoutMs: 15_000 })
      await a.getByText('Sign in').click()
      await a.getByTestId('sandbox-agent-key-field').waitFor({ timeoutMs: 8000 })
      await shot('thread-sign-in-owner')
      await type('sandbox-agent-key-field', 'crsr_0123456789abcdef')
      await click('sandbox-agent-key-save')
      await until('the key is saved', () => existsSync(signed))
      assert.deepEqual(JSON.parse(readFileSync(signed, 'utf8')), { daemon: 'studio', agent: 'cursor' })
    })
    rmSync(signed, { force: true })
  },
  'starting-slow': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_AT: 'both', SANDBOX_THREAD: 'starting', SANDBOX_STEP: 'setting_up' }, async ({ a, shot, text }) => {
    await a.getByTestId('sandbox-line').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-line'), /can take a minute/)
    await shot('thread-starting-slow')
  }),
})
