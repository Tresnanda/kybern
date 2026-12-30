// The scenes of `sandboxes.shots.ts` seen from another machine: Studio PC keeps the threads and their sandboxes, and the
// person is at this one. The settings are the same from both, and what is done here reaches the sandbox there.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { launchFixture } from '../requests/harness.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

const HERE = { SANDBOX_DEMO: 'used', SANDBOX_LIMIT: '25' }
const AWAY = { ...HERE, SANDBOX_OWNER: 'studio' }
const settings = async ({ a, page }: Tools) => {
  await page('rail-settings')
  await page('settings-tab-sandboxes')
  await a.getByTestId('sandbox-cost-total').waitFor({ timeoutMs: 15_000 })
  await a.getByTestId('sandbox-limit-max_children').waitFor()
}
const SECTIONS = ['sandbox-service-boat', 'sandbox-service-instabox', 'sandbox-cost-total', 'sandbox-cost-instabox', 'sandbox-cost-boat', 'sandbox-monthly-limit', 'sandbox-agent-claude-code', 'sandbox-agent-codex', 'sandbox-agent-cursor', 'sandbox-github-row', 'sandbox-limit-max_sandboxes']

export const ownerScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => ({
  /** Settings from the machine that keeps the threads and from another: the same words, and no machine's name. */
  'owner-settings': async (theme) => {
    const seen: string[][] = []
    for (const [name, env] of [['there', HERE], ['here', AWAY]] as const) await run(theme, env, async (tools) => {
      await settings(tools)
      const rows: string[] = []
      for (const id of SECTIONS) rows.push(await tools.text(id))
      seen.push(rows)
      assert.doesNotMatch(rows.join('\n'), /Studio PC|computer|machine/i)
      await tools.shot(`owner-settings-${name}`)
      for (let i = 0; i < 3; i++) { await tools.a.mouse.wheel({ x: 700, y: 400 }, 0, -1500); await Bun.sleep(150) }
      await tools.shot(`owner-settings-${name}-end`)
    })
    assert.deepEqual(seen[1], seen[0])
  },
  /** A sandbox Studio PC keeps is joined there, without saying so: the thread starts on Studio PC. */
  'owner-join': async (theme) => {
    const folder = mkdtempSync(path.join(tmpdir(), 'sandbox-sent-')), sent = path.join(folder, 'sent.json')
    await run(theme, { ...AWAY, SANDBOX_SENT: sent }, async ({ a, click, shot, gone }) => {
      await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
      await Bun.sleep(600)
      await click('machine-picker')
      await click('place-instabox')
      await a.getByTestId('sandbox-join-i2').waitFor({ timeoutMs: 15_000 })
      await shot('owner-join')
      await click('sandbox-join-i2')
      await gone('machine-picker-menu')
      await shot('owner-joined')
      await a.getByTestId('composer').fill('Port the profile page too')
      await a.getByTestId('composer').press('enter')
      for (const until = Date.now() + 8000; !existsSync(sent);) { assert.ok(Date.now() < until, 'the thread is created'); await Bun.sleep(50) }
      const created = JSON.parse(readFileSync(sent, 'utf8')) as { daemon: string; sandbox: unknown }
      assert.deepEqual([created.daemon, created.sandbox], ['studio', { service: 'instabox', box_id: 'i2' }])
    })
    rmSync(folder, { recursive: true, force: true })
  },
  /** The failed thread is open here and leaves its sandbox there: the open conversation follows. */
  'owner-run-there': (theme) => run(theme, { ...AWAY, SANDBOX_THREAD: 'failed' }, async ({ a, click, shot, text, gone }) => {
    await a.getByTestId('sandbox-run-here').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-run-here'), /Run on Studio PC/)
    await Bun.sleep(600)
    await shot('owner-failed')
    await click('sandbox-run-here')
    await gone('sandbox-failure')
    await shot('owner-ran-there')
  }),
  /** What a person can mend is mended here, also for a thread Studio PC keeps. */
  'owner-mend': (theme) => run(theme, { ...AWAY, SANDBOX_THREAD: 'failed', SANDBOX_PROBLEM: 'key' }, async ({ a, click, shot, text }) => {
    await a.getByTestId('sandbox-fix').waitFor({ timeoutMs: 15_000 })
    assert.doesNotMatch(await text('sandbox-failure'), /in Kybern on/)
    await Bun.sleep(600)
    await shot('owner-mend')
    await click('sandbox-fix')
    await a.getByTestId('sandbox-connect').waitFor()
    await shot('owner-mend-sheet')
  }),
  /** The Sandboxes page has the sandboxes that threads made for their agents. */
  'agents-page': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_AGENTS: 'working' }, async ({ a, page, shot }) => {
    await page('rail-sandboxes')
    await a.getByTestId('sandbox-row-agent-cart').waitFor({ timeoutMs: 15_000 })
    await shot('agents-page')
  }),
  /** The same when Studio PC keeps the thread and its agents: they are on the page here, and the sidebar names the service. */
  'agents-page-away': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_AGENTS: 'working', SANDBOX_OWNER: 'studio' }, async ({ a, page, shot }) => {
    await Bun.sleep(1_500)
    await shot('agents-sidebar-away')
    await page('rail-sandboxes')
    await a.getByTestId('sandbox-row-agent-cart').waitFor({ timeoutMs: 15_000 })
    await shot('agents-page-away')
  }),
  /** Disconnecting names every thread that has a sandbox there, whichever machine keeps it. */
  'owner-disconnect': (theme) => run(theme, AWAY, async (tools) => {
    await settings(tools)
    await tools.click('sandbox-service-boat-menu')
    await tools.click('sandbox-service-boat-disconnect')
    await Bun.sleep(400)
    await tools.shot('owner-disconnect')
  }),
})
