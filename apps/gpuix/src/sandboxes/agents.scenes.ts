// The scenes of `sandboxes.shots.ts` for agents in sandboxes: the line in their chat, the two cards, their labels, and the settings.
import assert from 'node:assert/strict'
import type { launchFixture } from '../requests/harness.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']

interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

const LEAD = { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'lead' }

export const agentScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => ({
  /** Closed at first, then by sandbox, then stopped: the line goes and nothing asks. */
  agents: (theme) => run(theme, { ...LEAD, SANDBOX_AGENTS: 'working' }, async ({ a, click, shot, text, gone }) => {
    await a.getByTestId('composer-tray').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('composer-tray-toggle'), /2 sandboxes·5 agents/)
    assert.match(await text('composer-tray-toggle'), /about \$0\.25 an hour/)
    assert.equal(await a.getByTestId('handoff-menu').count(), 1, 'a chat on this computer can be handed off')
    await shot('agents-line')
    await click('composer-tray-toggle')
    await a.getByTestId('sandbox-agent-agent-cart').waitFor()
    assert.match(await text('composer-tray-label-sandbox-box-heavy'), /acme-web-6/)
    // An agent of an agent is in the list too.
    await a.getByTestId('sandbox-agent-agent-coupons').waitFor()
    await shot('agents-open')
    await click('subagents-stop-all')
    await gone('composer-tray')
    await shot('agents-stopped')
  }),
  'agents-open-thread': (theme) => run(theme, { ...LEAD, SANDBOX_AGENTS: 'one' }, async ({ a, click, shot, text }) => {
    await a.getByTestId('composer-tray').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('composer-tray-toggle'), /1 sandbox·1 agent/)
    await click('composer-tray-toggle')
    await Bun.sleep(400)
    await click('sandbox-agent-agent-e2e')
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
    assert.equal(await a.getByTestId('handoff-menu').count(), 0, 'a chat in a sandbox has no Hand off')
    await shot('agent-thread')
  }),
  'agents-unpriced': (theme) => run(theme, { ...LEAD, SANDBOX_AGENTS: 'unpriced' }, async ({ a, shot, text }) => {
    await a.getByTestId('composer-tray').waitFor({ timeoutMs: 15_000 })
    assert.doesNotMatch(await text('composer-tray-toggle'), /hour/)
    await shot('agents-unpriced')
  }),
  'agents-starting': (theme) => run(theme, { ...LEAD, SANDBOX_AGENTS: 'starting' }, async ({ a, click, shot }) => {
    await a.getByTestId('composer-tray').waitFor({ timeoutMs: 15_000 })
    await click('composer-tray-toggle')
    await shot('agents-starting')
  }),
  'agents-results': (theme) => run(theme, { ...LEAD, SANDBOX_AGENTS: 'settled' }, async ({ a, click, shot }) => {
    await click('result-toggle-task-agent-audit')
    assert.equal(await a.getByTestId('composer-tray').count(), 0)
    await shot('agents-results')
  }),
  'card-agents': (theme) => run(theme, { ...LEAD, SANDBOX_CARD: 'agents', SANDBOX_AGENTS: 'settled' }, async ({ a, shot }) => {
    await a.getByTestId('approval-row-3').waitFor({ timeoutMs: 15_000 })
    await shot('card-agents')
  }),
  'card-pull': (theme) => run(theme, { ...LEAD, SANDBOX_CARD: 'pull', SANDBOX_AGENTS: 'settled' }, async ({ click, shot }) => {
    await shot('card-pull')
    await click('approval-expand')
    await shot('card-pull-open')
  }),
  'card-pull-short': (theme) => run(theme, { ...LEAD, SANDBOX_CARD: 'pull-short' }, async ({ a, shot }) => {
    await a.getByTestId('approval-row-2').waitFor({ timeoutMs: 15_000 })
    await shot('card-pull-short')
  }),
  /** Seen from another machine that keeps the threads: an agent in a sandbox shows its service, never that machine. */
  place: (theme) => run(theme, { ...LEAD, SANDBOX_AGENTS: 'working', SANDBOX_OWNER: 'studio' }, async ({ a, click, shot, text }) => {
    const none = async (id: string) => assert.equal(await a.getByTestId(id).count(), 0, `${id} is not drawn`)
    // The sidebar: the thread kept there wears the machine's badge, a sandbox thread and the agents under it the service's mark.
    await a.getByTestId('machine-lead').waitFor({ timeoutMs: 15_000 })
    for (const id of ['shared-1', 'agent-cart', 'agent-e2e']) { await a.getByTestId(`sandbox-${id}`).waitFor(); await none(`machine-${id}`) }
    // The agents list: the service's mark on the avatar and nothing more in the line; no machine.
    await click('launch-group-tool:call-agent-cart')
    await a.getByTestId('launch-sandbox-tool:call-agent-cart').waitFor()
    await none('launch-machine-tool:call-agent-cart')
    assert.doesNotMatch(await text('launch-member-tool:call-agent-e2e'), /Studio PC|Sandbox at/)
    await shot('place-agents')
    // An agent's own thread: the service in the title bar and the composer, not the machine.
    await click('child-agent-e2e')
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('header-sandbox').waitFor()
    await none('header-machine')
    await none('composer-machine')
    await shot('place-agent-thread')
  }),
  'agents-settings': (theme) => run(theme, { SANDBOX_DEMO: 'used' }, async ({ a, page, click, shot, text }) => {
    await page('rail-settings')
    await page('settings-tab-sandboxes')
    await a.getByTestId('sandbox-service-boat').waitFor({ timeoutMs: 15_000 })
    for (let i = 0; i < 3; i++) { await a.mouse.wheel({ x: 700, y: 400 }, 0, -1500); await Bun.sleep(150) }
    await a.getByTestId('sandbox-limit-max_children').waitFor()
    await shot('settings-agent-limits')
    await page('settings-tab-projects')
    await a.getByTestId('project-sandbox-agents').waitFor({ timeoutMs: 15_000 })
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -400)
    await shot('settings-project')
    await click('project-sandbox-agents-select')
    await click('project-sandbox-agents-select-allowed')
    assert.match(await text('project-sandbox-agents'), /Allowed/)
  }),
  'agents-tools': (theme) => run(theme, { SANDBOX_DEMO: 'used' }, async ({ a, page, click, shot, gone }) => {
    await page('rail-settings')
    await page('settings-tab-integrations')
    await click('mcp-server-github')
    await a.getByTestId('mcp-server-in-sandboxes').waitFor({ timeoutMs: 15_000 })
    await shot('settings-tool-internet')
    await click('mcp-server-cancel')
    await gone('mcp-server-dialog')
    await click('mcp-server-files')
    await a.getByTestId('mcp-server-in-sandboxes').waitFor()
    // A short window scrolls the dialog to its last rows.
    await a.mouse.wheel({ x: 500, y: 400 }, 0, -600)
    await Bun.sleep(250)
    assert.equal(await a.getByTestId('mcp-server-in-sandboxes-note').count(), 0)
    await shot('settings-tool-local')
    await click('mcp-server-in-sandboxes')
    await a.getByTestId('mcp-server-in-sandboxes-note').waitFor()
    await shot('settings-tool-local-on')
  }),
})
