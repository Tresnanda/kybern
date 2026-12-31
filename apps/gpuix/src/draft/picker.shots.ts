// Drives the new chat's project picker and the project a new chat starts in, and captures each state:
// `bun src/draft/picker.shots.ts [scene…]` (PNGs go to KYBERN_VERIFY_OUTPUT, else native/build/picker). Needs the patched addon and a
// screen; every scene has a scratch directory of its own.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.KYBERN_VERIFY_OUTPUT ?? 'native/build/picker')
mkdirSync(out, { recursive: true })
const themes = (process.env.PICKER_THEMES ?? 'dark,light').split(',').filter(Boolean)
const only = process.argv.slice(2)
const KEY = process.platform === 'darwin' ? 'cmd' : 'ctrl'
type App = Awaited<ReturnType<typeof launchFixture>>['app']

const PICKER = 'heading-project'
const wait = (a: App, id: string) => a.getByTestId(id).waitFor({ timeoutMs: 20_000 })
/** To whatever has the focus. */
const press = (a: App, keys: string) => a.call('keystrokes', { keys })
const click = async (a: App, id: string) => { await wait(a, id); await a.getByTestId(id).click() }
const until = async (what: string, check: () => Promise<boolean>) => { const end = Date.now() + 8000; while (!(await check())) { assert.ok(Date.now() < end, what); await Bun.sleep(60) } }
const headline = (a: App, name: string) => until(`the headline says ${name}`, async () => (await a.getByTestId('draft-hero').count()) > 0 && (await a.getByTestId('draft-hero').textContent()) === name)
const openPicker = async (a: App) => { await click(a, PICKER); await wait(a, `${PICKER}-search`); await Bun.sleep(150) }
const closed = (a: App) => until('the picker closes', async () => (await a.getByTestId(`${PICKER}-search`).count()) === 0)
/** The listed projects from top to bottom. */
async function rows(a: App, names: readonly string[]) {
  const seen: { name: string; y: number }[] = []
  for (const name of names) if (await a.getByTestId(`${PICKER}-${name}`).count()) seen.push({ name, y: (await a.getByTestId(`${PICKER}-${name}`).bounds()).y })
  return seen.sort((x, y) => x.y - y.y).map((row) => row.name)
}

interface Scene { theme: string; launch: (extra?: Record<string, string>) => Promise<App>; quit: () => Promise<void>; shot: (a: App, name: string) => Promise<void> }
const scenes: Record<string, { env?: Record<string, string>; run: (scene: Scene) => Promise<void> }> = {
  // The default, the order, the keys and a restart.
  recent: {
    run: async ({ launch, quit, shot }) => {
      let a = await launch()
      await headline(a, 'orchard')   // nothing opened yet: the newest thread
      for (const id of ['billing', 'docs', 'acme-api']) { await click(a, `thread-t-${id}`); await until(`${id} opens`, async () => (await a.getByTestId('draft-hero').count()) === 0); await Bun.sleep(250) }
      await click(a, 'new-chat')
      await headline(a, 'acme-api')
      await a.mouse.move({ x: 900, y: 30 })
      await openPicker(a)
      assert.deepEqual((await rows(a, ['acme-api', 'docs', 'billing', 'acme-web'])), ['docs', 'billing', 'acme-web'])
      await shot(a, 'open')
      await press(a, 'enter'); await closed(a)
      await headline(a, 'docs')
      await openPicker(a)
      await press(a, [...'we'].join(' '))
      await until('the list filters', async () => (await a.getByTestId(`${PICKER}-billing`).count()) === 0)
      assert.deepEqual(await rows(a, ['website', 'website-old', 'acme-web']), ['website', 'website-old', 'acme-web'])
      await shot(a, 'searching')
      await press(a, [...'zz'].join(' '))
      await wait(a, `${PICKER}-empty`)
      await shot(a, 'no-match')
      await press(a, 'enter')
      assert.equal(await a.getByTestId(`${PICKER}-search`).count(), 1, 'Enter with no match does nothing')
      await press(a, 'escape'); await closed(a)
      await headline(a, 'docs')
      await press(a, 'enter')   // focus went back to the headline
      await wait(a, `${PICKER}-search`); await Bun.sleep(150)
      await press(a, 'up'); await press(a, 'up')   // Add project, then Free chat
      await press(a, 'enter'); await closed(a)
      await headline(a, 'Free chat')
      await openPicker(a)
      await shot(a, 'from-free-chat')
      await press(a, 'escape'); await closed(a)
      await press(a, `${KEY}-n`)
      await headline(a, 'acme-api')
      await openPicker(a)
      await press(a, [...'free'].join(' '))
      await Bun.sleep(200); await shot(a, 'free-chat')
      await press(a, 'enter'); await closed(a)
      await headline(a, 'Free chat')
      await click(a, 'new-chat'); await headline(a, 'acme-api')
      await openPicker(a); await press(a, [...'billing'].join(' ')); await press(a, 'enter'); await closed(a)
      await headline(a, 'billing')
      await press(a, [...'hello'].join(' '))
      await Bun.sleep(300); await shot(a, 'picked-then-typed')
      await Bun.sleep(600); await quit()
      a = await launch()
      await headline(a, 'billing')      // the view the window was left on
      await click(a, 'new-chat')
      await headline(a, 'acme-api')     // the project of the last thread
      await quit()
    },
  },
  many: { env: { PICKER_PROJECTS: '30' }, run: async ({ launch, quit, shot }) => {
    const a = await launch(); await click(a, 'thread-t-acme-api'); await Bun.sleep(300); await click(a, 'new-chat'); await headline(a, 'acme-api'); await openPicker(a)
    await shot(a, 'thirty')
    for (let i = 0; i < 16; i++) await press(a, 'down')
    await Bun.sleep(200); await shot(a, 'thirty-scrolled')
    await quit()
  } },
  low: { env: { PICKER_PROJECTS: '30', KYBERN_WINDOW_SIZE: '900x600' }, run: async ({ launch, quit, shot }) => {
    const a = await launch(); await headline(a, 'orchard'); await openPicker(a); await shot(a, 'low-window'); await quit()
  } },
  one: { env: { PICKER_PROJECTS: '1' }, run: async ({ launch, quit, shot }) => {
    const a = await launch(); await headline(a, 'acme-web'); await openPicker(a); await shot(a, 'one'); await quit()
  } },
  long: { env: { PICKER_PROJECTS: 'long' }, run: async ({ launch, quit, shot }) => {
    const a = await launch(); await click(a, 'thread-t-docs'); await Bun.sleep(300); await click(a, 'thread-t-customer-support-inbox-for-enterprise-accounts'); await Bun.sleep(300)
    await click(a, 'new-chat'); await headline(a, 'customer-support-inbox-for-enterprise-accounts'); await openPicker(a); await shot(a, 'long'); await quit()
  } },
  // The Coordinator's draft has no Free chat; a task without a project picks from the same list, upwards.
  others: { run: async ({ launch, quit, shot }) => {
    const a = await launch(); await click(a, 'thread-t-docs'); await Bun.sleep(300)
    await click(a, 'create-coordinator-acme-web'); await headline(a, 'acme-web'); await openPicker(a)
    assert.equal(await a.getByTestId(`${PICKER}-free`).count(), 0)
    await shot(a, 'coordinator')
    await press(a, 'enter'); await headline(a, 'docs')
    await wait(a, 'draft'); await shot(a, 'coordinator-picked')
    await click(a, 'rail-tasks'); await click(a, 'task-row-loose'); await click(a, 'task-send-open'); await wait(a, 'tray-project'); await Bun.sleep(700); await click(a, 'tray-project'); await wait(a, 'tray-project-search')
    await shot(a, 'tray')
    await press(a, 'enter')
    await until('the chip names the project', async () => (await a.getByTestId('tray-project').textContent()).includes('docs'))
    await quit()
  } },
  // Every thread is another machine's, and its lists arrive after this one's.
  remote: { env: { PICKER_REMOTE: '1' }, run: async ({ launch, quit, shot }) => {
    let a = await launch()
    await click(a, 'thread-t-docs'); await Bun.sleep(500)
    await click(a, 'thread-t-billing'); await Bun.sleep(500)
    await click(a, 'new-chat'); await headline(a, 'billing')
    await openPicker(a)
    assert.equal(await a.getByTestId(`${PICKER}-docs`).count(), 0)
    assert.deepEqual(await rows(a, ['docs-here', 'dotfiles', 'acme-web']), ['docs-here', 'acme-web', 'dotfiles'])
    await shot(a, 'remote')
    await press(a, 'escape'); await closed(a)
    await openPicker(a); await press(a, [...'free'].join(' ')); await press(a, 'enter'); await headline(a, 'Free chat')
    await Bun.sleep(700); await quit()
    a = await launch()                  // left on a draft without a project: the last one, once Studio PC has answered
    await headline(a, 'billing')
    await quit()
  } },
}

for (const theme of themes) for (const [name, scene] of Object.entries(scenes)) {
  if (only.length && !only.includes(name)) continue
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-picker-'))
  writeFileSync(path.join(scratch, 'ssh_config'), '')
  let running: Awaited<ReturnType<typeof launchFixture>> | undefined
  const quit = async () => { await running?.close(); running = undefined }
  const shot = async (a: App, id: string) => { await Bun.sleep(350); await a.screenshot({ path: path.join(out, `${id}-${theme}.png`) }) }
  try {
    await scene.run({
      theme, quit, shot,
      launch: async (extra = {}) => {
        running = await launchFixture(path.join(import.meta.dir, 'picker.fixture.tsx'), {
          GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_APPEARANCE: theme, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
          KYBERN_SSH_CONFIG: path.join(scratch, 'ssh_config'), KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_WINDOW_SIZE: '1180x820', ...scene.env, ...extra,
        })
        await wait(running.app, 'app-ready')
        return running.app
      },
    })
    console.log(`ok ${name}-${theme}`)
  } catch (error) {
    await running?.app.screenshot({ path: path.join(out, `failed-${name}-${theme}.png`) }).catch(() => {})
    console.error(`failed ${name}-${theme}`, running?.diagnostics().slice(-1500))
    throw error
  } finally { await quit(); rmSync(scratch, { recursive: true, force: true }) }
}
