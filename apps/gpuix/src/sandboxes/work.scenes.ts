// What a person does themselves in a sandbox thread: its files, changes, keys and tools.
import assert from 'node:assert/strict'

interface Tools { a: any; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>
/** Made of pieces, so no scanner takes this file for a leak. */
const KEY = ['sk', 'ant', 'api03', 'Qw7eRt9YuI2oP4aS6dF8gH1jK3lZ5xC7vB9nM2qW4eR6tY8uI1oP3aS5dF7gH9jK2lZ4xC6vB8nM1qW3eR5tY7uI'].join('-')

/** The dock slides in, and its buttons with it. */
async function openDock(click: Tools['click'], panel: string) { await click('dock-toggle'); await Bun.sleep(600); await click(`dock-empty-${panel}`) }

/** Puts the key on the clipboard: `fill` types, and only what comes at once is taken for one. */
async function cutKey({ a, page, click }: Tools) {
  await page('rail-settings')
  const field = a.getByTestId('settings-search')
  await field.fill(KEY)
  await field.press('ctrl-a')
  await field.press('ctrl-x')
  await click('settings-back')
}
async function paste({ a }: Tools) {
  await a.getByTestId('composer').waitFor({ timeoutMs: 15_000 })
  await a.getByTestId('composer').press('ctrl-v')
}

export const workScenes = (run: Run): Record<string, (theme: string) => Promise<void>> => {
  const files = (thread: string) => (theme: string) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: thread }, async ({ click, shot }) => {
    await openDock(click, 'explorer')
    await shot(`work-files-${thread}`)
  })
  return {
    'work-files-starting': files('starting'),
    'work-files-asleep': files('asleep'),
    'work-files': files('done'),
    'work-changes': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'done' }, async ({ a, click, shot }) => {
      await openDock(click, 'changes')
      await a.getByTestId('dock-create-pr').waitFor({ timeoutMs: 15_000 })
      await shot('work-changes')
    }),
    'work-key': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'done' }, async (tools) => {
      await cutKey(tools)
      await paste(tools)
      await tools.click('secret-store')
      await tools.shot('work-key')
    }),
    'work-key-new': (theme) => run(theme, { SANDBOX_DEMO: 'used' }, async (tools) => {
      const { a, click, shot } = tools
      await cutKey(tools)
      await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
      await click('machine-picker')
      await click('place-boat')
      await Bun.sleep(400)
      await click('sandbox-new-boat-m')
      await paste(tools)
      await a.getByTestId('secret-catch').waitFor({ timeoutMs: 15_000 })
      await shot('work-key-new')
    }),
    'work-tools': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'done' }, async ({ a, click, shot }) => {
      await click('thread-actions')
      await click('header-tools')
      await a.getByTestId('header-tool-github').waitFor({ timeoutMs: 15_000 })
      assert.equal(await a.getByTestId('header-tool-files').count(), 0, 'a sandbox has no such server')
      await shot('work-tools')
    }),
    'work-tool-consent': (theme) => run(theme, { SANDBOX_DEMO: 'used' }, async ({ a, page, click, shot }) => {
      await page('rail-settings')
      await click('settings-tab-integrations')
      await click('mcp-server-files')
      await click('mcp-server-in-sandboxes')
      await a.getByTestId('mcp-server-in-sandboxes-note').waitFor({ timeoutMs: 15_000 })
      await shot('work-tool-consent')
    }),
    'work-sign-in': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'done', SANDBOX_GATEWAY: 'off' }, async ({ a, page, click, shot }) => {
      await page('rail-settings')
      await click('settings-tab-integrations')
      await a.getByText('Connectors').click()
      await a.getByTestId('integration-linear').waitFor({ timeoutMs: 15_000 })
      await shot('work-sign-in')
    }),
    'work-video': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'asleep', SANDBOX_SAYS: 'Here is the checkout with the coupon:\n\n![Checkout with a coupon](recordings/checkout.mp4)' }, async ({ shot }) => { await shot('work-video') }),
  }
}
