// The scenes of `sandboxes.shots.ts` for what sandboxes cost, the monthly limit, and the ways on after a failure.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { launchFixture } from '../requests/harness.ts'
import { subjectsShown } from './cost.fixture.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']

interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; type: (id: string, text: string) => Promise<void>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

const USED = { SANDBOX_DEMO: 'used' }
const settings = async ({ a, page, click }: Tools) => {
  await page('rail-settings')
  await click('settings-tab-sandboxes')
  await a.getByTestId('sandbox-cost-total').waitFor({ timeoutMs: 15_000 })
}
/** Never a subject, and never the words of another kind of problem. */
const RAW = /sandbox_|is offline|is signed out|HTTP \d/

export const costScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => ({
  /** The month by service, one of them opened, and a limit typed in. */
  cost: (theme) => run(theme, USED, async (tools) => {
    const { a, click, shot, text, type } = tools
    await settings(tools)
    assert.match(await text('sandbox-cost-total'), /About \$4\.17/)
    await shot('cost')
    await click('sandbox-cost-instabox')
    assert.match(await text('sandbox-cost-instabox-open'), /acme-web.*acme-web-4.*coupon-lab.*2 others/s)
    await shot('cost-open')
    await type('sandbox-monthly-limit-field', '$3 a month')
    await a.getByTestId('sandbox-monthly-limit-field').press('enter')
    await a.getByText('Reached. New sandboxes ask first, running ones go on.').waitFor({ timeoutMs: 8000 })
    await shot('cost-limit-reached')
  }),
  /** One service is the whole amount: its projects follow at once. */
  'cost-one-service': (theme) => run(theme, { ...USED, SANDBOX_COST: 'one', SANDBOX_LIMIT: '25' }, async (tools) => {
    await settings(tools)
    await tools.click('sandbox-cost-web')
    await tools.shot('cost-one-service')
  }),
  'cost-missing': (theme) => run(theme, { ...USED, SANDBOX_COST: 'missing' }, async (tools) => {
    await settings(tools)
    assert.match(await tools.text('sandbox-cost-total'), /At least \$4\.17/)
    await tools.shot('cost-at-least')
  }),
  'cost-nothing': (theme) => run(theme, { ...USED, SANDBOX_COST: 'nothing' }, async (tools) => {
    await settings(tools)
    await tools.shot('cost-nothing-yet')
  }),
  'cost-fails': (theme) => run(theme, { ...USED, SANDBOX_COST: 'fails' }, async ({ a, click, shot, page }) => {
    await page('rail-settings')
    await click('settings-tab-sandboxes')
    await a.getByTestId('sandbox-cost-problem').waitFor({ timeoutMs: 15_000 })
    await shot('cost-fails')
  }),
  /** The Usage page only points to the other bill. */
  'cost-usage': (theme) => run(theme, USED, async ({ a, click, shot }) => {
    await click('rail-usage')
    await a.getByTestId('usage-estimate').waitFor({ timeoutMs: 15_000 })
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -4000)
    await a.getByTestId('usage-sandboxes').waitFor({ timeoutMs: 15_000 })
    await shot('usage-link')
    await click('usage-sandboxes')
    await a.getByTestId('sandbox-cost-total').waitFor({ timeoutMs: 15_000 })
    await shot('usage-link-lands')
  }),
  'card-limit': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'starting', SANDBOX_CARD: 'limit', SANDBOX_REFUSES: '1' }, async ({ a, click, shot, text }) => {
    await a.getByTestId('approval-panel').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('approval-panel'), /Start another Boat sandbox\?/)
    assert.equal(await a.getByTestId('approval-cancel').count(), 0, 'no turn runs that could be cancelled')
    await shot('card-limit')
    await click('approval-row-2')
    await a.getByText('This limit is too low now. Sandboxes cost about $26.40 this month. Allow this one, or set a higher limit in Kybern\'s settings.').waitFor({ timeoutMs: 8000 })
    await shot('card-limit-too-low')
  }),
  /** The sandbox's own words and the ways on; Try again goes to the same thread. */
  'failed-key': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'failed', SANDBOX_PROBLEM: 'key' }, async ({ a, click, shot, text, gone }) => {
    await a.getByTestId('sandbox-fix').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-failure'), /instabox no longer accepts Kybern's connection.*Your message is kept\./s)
    await Bun.sleep(600)
    await shot('failed-connect-again')
    await click('sandbox-fix')
    await a.getByTestId('sandbox-connect').waitFor()
    await shot('failed-connect-again-sheet')
    await click('sandbox-connect-cancel')
    await gone('sandbox-connect')
    assert.equal(await a.getByTestId('sandbox-try-again').count(), 0, 'it would only fail again')
    await click('sandbox-fix')
    await a.getByTestId('sandbox-connect').waitFor()
    await click('sandbox-connect-start')
    await a.getByTestId('sandbox-try-again').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-failure'), /hasn’t started yet.*Your message is kept\./s)
    await shot('failed-connected')
    await click('sandbox-try-again')
    await a.getByTestId('sandbox-line').waitFor({ timeoutMs: 8000 })
  }),
  'failed-key-settings': (theme) => run(theme, { ...USED, SANDBOX_PROBLEM: 'key' }, async ({ a, click, shot, text, page }) => {
    await page('rail-settings')
    await click('settings-tab-sandboxes')
    await a.getByTestId('sandbox-service-instabox-replace').waitFor({ timeoutMs: 15_000 })
    assert.doesNotMatch(await text('sandbox-service-instabox'), RAW)
    await shot('settings-connect-again')
  }),
  /** Work that is only in the sandbox is left there after a question, not by the first tap. */
  'run-here-unsaved': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'failed', SANDBOX_UNSAVED: '1' }, async ({ a, click, shot, text, gone }) => {
    await click('sandbox-run-here')
    await a.getByTestId('sandbox-leave-unsaved').waitFor({ timeoutMs: 8000 })
    assert.match(await text('sandbox-leave-unsaved'), /28 December at 14:03/)
    await shot('run-here-unsaved')
    await click('sandbox-leave-unsaved-cancel')
    await gone('sandbox-leave-unsaved')
    assert.equal(await a.getByTestId('sandbox-failure').count(), 1, 'nothing moved')
    await click('sandbox-run-here')
    await click('sandbox-leave-unsaved-confirm')
    await gone('sandbox-failure')
  }),
  /** It vanished: with a message waiting, and with none. */
  'failed-gone': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'failed', SANDBOX_PROBLEM: 'gone' }, async ({ a, shot }) => {
    await a.getByTestId('sandbox-failure').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(600)
    await shot('failed-gone')
  }),
  lost: (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'lost' }, async ({ a, shot, text }) => {
    await a.getByTestId('sandbox-vanished').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-vanished'), /after 28 December at 14:03 is lost/)
    assert.equal(await a.getByTestId('sandbox-notice').count(), 0, 'the card says it, once')
    await shot('lost')
  }),
  /** Said by the daemon in the thread: a sandbox that was found again, and a deletion that waits. */
  notices: (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'asleep', SANDBOX_NOTICE: 'found' }, async ({ a, shot }) => {
    await a.getByTestId('sandbox-notice').waitFor({ timeoutMs: 15_000 })
    await shot('notice-found-again')
  }),
  'agent-not-installed': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'failed', SANDBOX_PROBLEM: 'agent' }, async ({ a, click, shot, text }) => {
    await a.getByTestId('sandbox-failure').waitFor({ timeoutMs: 15_000 })
    assert.doesNotMatch(await text('sandbox-failure'), /ETARGET/)
    await Bun.sleep(600)
    await shot('agent-not-installed')
    await click('sandbox-failure-details')
    await a.getByTestId('sandbox-failure-detail').waitFor()
    assert.match(await text('sandbox-failure-detail'), /ETARGET/)
    await shot('agent-not-installed-details')
  }),
  /** The two stages of an agent the sandbox doesn't have yet. */
  'step-preparing': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'starting', SANDBOX_STEP: 'preparing_box' }, async ({ a, shot, text }) => {
    await a.getByTestId('sandbox-line').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-line'), /Preparing the sandbox…/)
    await shot('step-preparing')
  }),
  'step-installing': (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'starting', SANDBOX_STEP: 'installing_agent' }, async ({ a, shot, text }) => {
    await a.getByTestId('sandbox-line').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-line'), /Installing Claude Code…/)
    await shot('step-installing')
  }),
  /** Deleting was asked for, and the work can't be saved. What the question named is what is sent. */
  'delete-unsaved': (theme) => {
    const sent = path.join(mkdtempSync(path.join(tmpdir(), 'sandbox-sent-')), 'sent.json')
    return run(theme, { ...USED, SANDBOX_DELETING: 'one', SANDBOX_SENT: sent }, async ({ a, page, click, shot, text, gone }) => {
      await page('rail-sandboxes')
      await click('sandbox-row-menu-asleep')
      await click('sandbox-menu-delete')
      assert.match(await text('sandbox-delete'), /Delete acme-api-1 without saving\?.*after 28 December at 14:03 isn’t saved on this computer and will be lost\./s)
      await shot('delete-unsaved')
      await click('sandbox-delete-cancel')
      await gone('sandbox-delete')
      assert.equal(existsSync(sent), false, 'Cancel sends nothing')
      await click('sandbox-row-menu-asleep')
      await click('sandbox-menu-delete')
      await click('sandbox-delete-confirm')
      await gone('sandbox-delete')
      const { without_saving, threads } = JSON.parse(readFileSync(sent, 'utf8'))
      assert.deepEqual([threads, without_saving], [['asleep'], [{ thread_id: 'asleep', saved_at: new Date(new Date().getFullYear(), 11, 28, 14, 3).toISOString() }]])
    })
  },
  'delete-never-saved': (theme) => run(theme, { ...USED, SANDBOX_DELETING: 'new' }, async ({ a, page, click, shot }) => {
    await page('rail-sandboxes')
    await click('sandbox-row-menu-asleep')
    await click('sandbox-menu-delete')
    await a.getByTestId('sandbox-delete-confirm').waitFor()
    await shot('delete-never-saved')
  }),
  /** More would be lost by the time the person says yes: the same question, with the new list. */
  'delete-unsaved-shared': (theme) => run(theme, { ...USED, SANDBOX_DELETING: 'several' }, async ({ a, page, click, shot, text, gone }) => {
    await page('rail-sandboxes')
    await click('sandbox-row-menu-shared-1')
    await click('sandbox-menu-delete')
    assert.doesNotMatch(await text('sandbox-delete'), /Write tests/)
    await shot('delete-unsaved-one-of-two')
    await click('sandbox-delete-confirm')
    for (const until = Date.now() + 8000; !/Write tests for the settings page” from the start/.test(await text('sandbox-delete'));) { assert.ok(Date.now() < until, 'it asks again'); await Bun.sleep(50) }
    await shot('delete-unsaved-more')
    await click('sandbox-delete-confirm')
    await gone('sandbox-delete')
  }),
  /** A project isn't removed while its threads have sandboxes: one leads to its question, several to their list. */
  'remove-project': (theme) => run(theme, USED, async ({ a, click, shot }) => {
    await a.getByTestId('project-api').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('project-api').click({ button: 2 })
    await click('project-menu-remove')
    await a.getByText('This project still has a sandbox').waitFor({ timeoutMs: 8000 })
    await shot('remove-project-one')
    await a.getByText('Delete sandbox…').click()
    await a.getByTestId('sandbox-delete-confirm').waitFor({ timeoutMs: 8000 })
    await shot('remove-project-one-asks')
    await click('sandbox-delete-cancel')
  }),
  'remove-project-several': (theme) => run(theme, USED, async ({ a, click, shot }) => {
    await a.getByTestId('project-web').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('project-web').click({ button: 2 })
    await click('project-menu-remove')
    await a.getByText('This project still has 6 sandboxes').waitFor({ timeoutMs: 8000 })
    await shot('remove-project-several')
    await a.getByText('Show sandboxes').click()
    await a.getByTestId('sandbox-row-shared-1').waitFor({ timeoutMs: 8000 })
  }),
  /** Sandboxes left at a service: disconnected, and connected with another account. */
  'left-behind': (theme) => run(theme, { ...USED, SANDBOX_LEFT: 'off' }, async ({ a, page, click, shot, text }) => {
    await page('rail-settings')
    await click('settings-tab-sandboxes')
    await a.getByTestId('sandbox-service-boat-connect').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-service-boat'), /2 sandboxes are still at Boat.*sam@acme\.example/s)
    await shot('left-behind')
  }),
  'left-behind-other': (theme) => run(theme, { ...USED, SANDBOX_LEFT: 'other' }, async ({ a, page, click, shot, text }) => {
    await page('rail-settings')
    await click('settings-tab-sandboxes')
    await a.getByTestId('sandbox-service-boat-replace').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-service-boat'), /sam@acme\.example/)
    await shot('left-behind-other-account')
  }),
  /** Every subject there is, one after another in the same thread, without words of the daemon's own. */
  subjects: (theme) => run(theme, { ...USED, SANDBOX_THREAD: 'failed', SANDBOX_PROBLEM: 'every' }, async ({ a, click, text }) => {
    const titles = new Set<string>()
    for (let i = 0; i < subjectsShown; i++) {
      await a.getByTestId('sandbox-failure').waitFor({ timeoutMs: 15_000 })
      const until = Date.now() + 8000
      let shown = await text('sandbox-failure')
      while (titles.has(shown)) { assert.ok(Date.now() < until, `subject ${i} shows`); await Bun.sleep(50); shown = await text('sandbox-failure') }
      assert.doesNotMatch(shown, RAW)
      titles.add(shown)
      await click('sandbox-try-again')
    }
    console.log([...titles].join('\n'))
  }),
})
