// The scenes of `sandboxes.shots.ts` for the Sandboxes page: the month, a row for each sandbox, who uses it and what can be done.
import assert from 'node:assert/strict'
import type { launchFixture } from '../requests/harness.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

const USED = { SANDBOX_DEMO: 'used' }
/** The owner's own case: one sandbox, thirteen agents of one thread, and the template. */
const ALONE = { ...USED, SANDBOX_AGENTS: 'thirteen', SANDBOX_ALONE: '1' }
const ready = async ({ a, page }: Tools, box = 'b1') => {
  await page('rail-sandboxes')
  await a.getByTestId(`sandbox-row-${box}`).waitFor({ timeoutMs: 15_000 })
}
const until = async (what: string, done: () => Promise<boolean>) => { for (const end = Date.now() + 8000; !(await done());) { assert.ok(Date.now() < end, what); await Bun.sleep(50) } }

export const pageScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => ({
  /** Two services, one that waits, one that is shared, a template: a row for each sandbox. */
  page: (theme) => run(theme, USED, async (tools) => {
    const { a, click, shot, text } = tools
    await ready(tools)
    assert.match(await text('sandbox-month-total'), /\$4\.17/)
    assert.equal(await a.getByTestId('sandbox-row-b2').count(), 1)
    assert.match(await text('sandbox-row-b1'), /acme-web-1.*4 CPUs, 8 GB · acme-web.*Waiting for you/s)
    await shot('page-in-use')
    await click('sandbox-row-i2')
    await a.getByTestId('sandbox-use-shared-2').waitFor()
    await a.getByTestId('sandbox-month-days').hover()
    // The middle of the month, wherever the pointer is above or below the line.
    assert.match(await text('sandbox-month-detail'), /^[A-Z][a-z]{2} 1[56]/)
    await shot('page-open')
    await click('sandbox-row-menu-i2')
    await a.getByTestId('sandbox-menu-delete').waitFor()
    await shot('page-menu')
    await click('sandbox-menu-delete')
    await a.getByTestId('sandbox-delete-confirm').waitFor()
    await shot('delete-shared')
  }),
  /** Thirteen agents are one row, and one thread inside it. */
  'page-agents': (theme) => run(theme, { ...ALONE, SANDBOX_LIMIT: '100' }, async (tools) => {
    const { a, click, shot, text } = tools
    await ready(tools, 'box-heavy')
    await shot('page-agents')
    await click('sandbox-row-box-heavy')
    assert.match(await text('sandbox-use-lead'), /Rebuild the checkout.*13 agents/s)
    assert.equal(await a.getByTestId('sandbox-use-agent-1').count(), 0, 'agents are never listed')
    await shot('page-agents-open')
    await click('sandbox-row-menu-box-heavy')
    await click('sandbox-menu-delete')
    assert.match(await text('sandbox-delete'), /13 agents of “Rebuild the checkout” run in it\. Kybern stops them and saves their work first\./)
    await shot('page-agents-delete')
    await click('sandbox-delete-cancel')
    await click('sandbox-use-lead')
    await a.getByTestId('composer').waitFor({ timeoutMs: 15_000 })
  }),
  /** Studio PC keeps everything: the same page, and no machine's name. */
  'page-away': (theme) => run(theme, { ...USED, SANDBOX_AGENTS: 'working', SANDBOX_OWNER: 'studio', SANDBOX_LIMIT: '25' }, async (tools) => {
    await ready(tools)
    await tools.click('sandbox-row-box-heavy')
    assert.match(await tools.text('sandbox-use-lead'), /3 agents/)
    assert.doesNotMatch(await tools.text('sandboxes-page'), /Studio/)
    await tools.shot('page-away')
  }),
  /** Studio PC's Kybern is from before the list: its threads say what there is. */
  'page-away-old': (theme) => run(theme, { ...USED, SANDBOX_AGENTS: 'working', SANDBOX_OWNER: 'studio', SANDBOX_NO_LIST: '1' }, async (tools) => {
    await ready(tools)
    await tools.click('sandbox-row-box-heavy')
    assert.match(await tools.text('sandbox-use-lead'), /3 agents/)
    await tools.shot('page-away-old')
  }),
  /** The template goes after its own question; the list follows by itself, as when a sandbox falls asleep. */
  'page-template': (theme) => run(theme, ALONE, async ({ a, click, shot, text, gone, page }) => {
    await page('rail-sandboxes')
    await click('sandbox-row-menu-b0')
    assert.equal(await a.getByTestId('sandbox-menu-sleep').count(), 0)
    await click('sandbox-menu-delete')
    assert.match(await text('sandbox-delete'), /Delete acme-web-template\?.*Kybern makes another one after the next new sandbox\./s)
    await shot('page-template-delete')
    await click('sandbox-delete-confirm')
    await gone('sandbox-row-b0')
  }),
  'page-sleep': (theme) => run(theme, USED, async (tools) => {
    await ready(tools, 'i1')
    await tools.click('sandbox-row-menu-i1')
    await tools.click('sandbox-menu-sleep')
    await until('it says that it sleeps', async () => /Asleep/.test(await tools.text('sandbox-row-i1')))
  }),
  /** What can't be read says so in its place, and the rest is there. */
  'page-fails': (theme) => run(theme, { ...USED, SANDBOX_LIST: 'fails', SANDBOX_COST: 'fails' }, async ({ a, page, shot }) => {
    await page('rail-sandboxes')
    await a.getByTestId('sandboxes-problem').waitFor({ timeoutMs: 15_000 })
    assert.equal(await a.getByTestId('sandboxes-cost-problem').count(), 0, 'one card for one trouble')
    await shot('page-fails')
  }),
  'page-cost-fails': (theme) => run(theme, { ...USED, SANDBOX_COST: 'fails' }, async (tools) => {
    await ready(tools)
    await tools.a.getByTestId('sandboxes-cost-problem').waitFor()
    await tools.shot('page-cost-fails')
  }),
  'page-missing': (theme) => run(theme, { ...USED, SANDBOX_COST: 'missing' }, async (tools) => {
    await ready(tools)
    assert.match(await tools.text('sandbox-month-total'), /\$4\.17\+/)
  }),
  /** Every sandbox is deleted: the month stays, and no row is left. */
  'page-all-deleted': (theme) => run(theme, { SANDBOX_DEMO: 'ready', SANDBOX_COST: 'one' }, async ({ a, page, shot }) => {
    await page('rail-sandboxes')
    await a.getByTestId('sandbox-month').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('sandboxes-new').waitFor()
    await shot('page-all-deleted')
  }),
  /** The month's first days, and one whose first sandbox came late: the line is short or flat, and still ends at the amount. */
  'page-early': async (theme) => {
    for (const [name, env] of [['day-1', { SANDBOX_TODAY: '1' }], ['day-2', { SANDBOX_TODAY: '2' }], ['late', { SANDBOX_SINCE: '24' }]] as const) await run(theme, { ...ALONE, SANDBOX_LIMIT: '100', ...env }, async (tools) => {
      await ready(tools, 'box-heavy')
      assert.match(await tools.text('sandbox-month-total'), /\$42\.10.*of \$100/s)
      await tools.shot(`page-${name}`)
    })
  },
  'page-nothing-ran': (theme) => run(theme, { ...USED, SANDBOX_COST: 'nothing' }, async (tools) => {
    await ready(tools)
    assert.equal(await tools.a.getByTestId('sandbox-month').count(), 0)
    await tools.shot('page-nothing-ran')
  }),
  /** Without a pointer: the days by arrow, a row, its menu, and a thread. */
  keyboard: (theme) => run(theme, USED, async (tools) => {
    const { a, shot, text } = tools
    await ready(tools)
    await a.getByTestId('sandboxes-new').press('tab')
    await a.getByTestId('sandbox-month-total').press('tab')
    await a.getByTestId('sandbox-month-days').press('left')
    assert.match(await text('sandbox-month-detail'), /[A-Z][a-z]{2} \d/)
    await shot('keyboard-day')
    await a.getByTestId('sandbox-month-days').press('tab')
    await shot('keyboard-row')
    await a.getByTestId('sandbox-row-i2').press('enter')
    await a.getByTestId('sandbox-use-shared-1').waitFor()
    await a.getByTestId('sandbox-row-i2').press('tab')
    await a.getByTestId('sandbox-row-menu-i2').press('enter')
    await a.getByTestId('sandbox-menu-sleep').waitFor()
    await shot('keyboard-menu')
    await a.getByTestId('sandbox-row-menu-i2').press('escape')
    await a.getByTestId('sandbox-use-shared-1').press('enter')
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
  }),
})
