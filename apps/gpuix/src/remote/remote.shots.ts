// Drives the remote screens on their fixture and captures them: `bun src/remote/remote.shots.ts [scene…]` (PNGs go to
// KYBERN_VERIFY_OUTPUT, else native/build/remote; REMOTE_THEMES chooses the look). Needs the patched addon and a screen; every launch
// uses a scratch directory.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.KYBERN_VERIFY_OUTPUT ?? 'native/build/remote')
mkdirSync(out, { recursive: true })
const themes = (process.env.REMOTE_THEMES ?? 'dark,light').split(',').filter(Boolean)
type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; click: (id: string) => Promise<void>; wait: (id: string) => Promise<void>; shot: (name: string) => Promise<void> }
type Scene = [env: Record<string, string>, steps: (tools: Tools) => Promise<void>]

const THREAD = { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'shared-1', SANDBOX_SAYS: 'The settings page is ported. I’m checking it in the browser now: the store name and the currency save, and an empty address is refused.' }
/** The right sidebar at its narrowest. */
const PHONE = { ...THREAD, REMOTE_DOCK: '416' }
/** Out of the way, so that no tooltip or hover is in the picture. */
const away = (a: App) => a.mouse.move({ x: 700, y: 896 })

async function openDesktop({ a, click, wait }: Tools) {
  await click('header-sandbox')
  await wait('desktop-pane')
  assert.equal(await a.getByTestId('tab-desktop').count(), 1)
  await away(a)
}
async function openPhone({ a, click, wait }: Tools, id = 'phone-pane') {
  await click('dock-toggle')
  // The sidebar slides in.
  await Bun.sleep(500)
  await click('dock-empty-phone')
  await wait(id)
  await away(a)
  await Bun.sleep(400)
}
const drag = async (a: App, from: { x: number; y: number }, by: number) => { await a.mouse.move(from); await a.mouse.down(from); for (const part of [0.3, 1]) await a.mouse.move({ x: from.x + by * part, y: from.y }, { pressedButton: 0 }); await a.mouse.up({ x: from.x + by, y: from.y }); await away(a) }
async function split(tools: Tools) {
  await openDesktop(tools)
  await tools.a.call('keystrokes', { keys: process.platform === 'darwin' ? 'cmd-\\' : 'ctrl-\\' })
  await Bun.sleep(500)
}
const openPicker = async ({ a, click, wait }: Tools) => {
  await wait('model-picker')
  const place = async () => JSON.stringify(await a.getByTestId('machine-picker').bounds())
  for (let last = ''; last !== (last = await place());) await Bun.sleep(150)
  await click('machine-picker')
  await wait('machine-picker-menu')
}
const desktop = (state: string, name = `desktop-${state}`): Scene => [{ ...THREAD, REMOTE_DESKTOP: state }, async (tools) => { await openDesktop(tools); await tools.shot(name) }]

/** A machine, or none, without a phone to show. */
const without = (phones: string, id = `phone-${phones}`, name = id): Scene => [{ ...PHONE, REMOTE_PHONES: phones }, async (tools) => { await openPhone(tools, id); await tools.shot(name) }]

const SCENES: Record<string, Scene> = {
  'desktop-watching': [{ ...THREAD, REMOTE_DESKTOP: 'watching' }, async (tools) => {
    const { a, click, shot, wait } = tools
    await openDesktop(tools)
    await shot('desktop-watching')
    // A click on the picture takes control, and the button gives it back.
    await click('remote-picture-i2')
    await wait('remote-hand-back')
    await click('remote-hand-back')
    await wait('remote-take-control')
    assert.equal(await a.getByTestId('remote-hand-back').count(), 0)
  }],
  'desktop-you': desktop('mine', 'desktop-you'),
  'desktop-other': desktop('other'),
  'desktop-other-rests': desktop('other-rests'),
  'desktop-free': [{ ...THREAD, REMOTE_DESKTOP: 'free' }, async (tools) => {
    await openDesktop(tools)
    assert.equal(await tools.a.getByTestId('remote-take-control').count() + await tools.a.getByTestId('remote-hand-back').count(), 0, 'nobody to take it from')
    await tools.shot('desktop-free')
  }],
  'desktop-asleep': [{ ...THREAD, SANDBOX_THREAD: 'asleep-pay', REMOTE_DESKTOP: 'asleep' }, async (tools) => {
    await openDesktop(tools)
    await tools.shot('desktop-asleep')
    await tools.click('desktop-asleep-action')
    await tools.wait('desktop-waking')
    await away(tools.a)
    await tools.shot('desktop-waking')
  }],
  'desktop-sound': [{ ...THREAD, REMOTE_DESKTOP: 'sound' }, async (tools) => {
    await openDesktop(tools)
    await tools.shot('desktop-sound')
    await tools.click('remote-sound')
    assert.equal(await tools.a.getByTestId('tab-desktop').count(), 1)
  }],
  'desktop-reconnecting': desktop('reconnecting'),
  'desktop-lost': desktop('lost'),
  'desktop-split': [{ ...THREAD, REMOTE_DESKTOP: 'watching' }, async (tools) => { await split(tools); await tools.shot('desktop-split') }],
  'desktop-narrow': [{ ...THREAD, REMOTE_DESKTOP: 'free' }, async (tools) => {
    await split(tools)
    const pane = await tools.a.getByTestId('desktop-pane').bounds()
    await drag(tools.a, { x: pane.x, y: 500 }, 230)
    await tools.shot('desktop-narrow')
  }],
  'phone-iphone': [{ ...PHONE, REMOTE_AGENT: 'works' }, async (tools) => { await openPhone(tools); await tools.shot('phone-iphone') }],
  'phone-free': [{ ...PHONE, REMOTE_AGENT: 'none' }, async (tools) => {
    await openPhone(tools)
    await tools.wait('phone-home')
    await tools.shot('phone-free')
    await tools.click('phone-more')
    await tools.wait('phone-float')
    await away(tools.a)
    await tools.shot('phone-menu')
  }],
  'phone-android': [{ ...PHONE, REMOTE_PHONES: 'android' }, async (tools) => { await openPhone(tools); await tools.shot('phone-android') }],
  'phone-list': [PHONE, async (tools) => {
    await openPhone(tools)
    await tools.click('phone-picker')
    await tools.wait('phone-iphone-17')
    await away(tools.a)
    await tools.shot('phone-list')
    await tools.click('phone-iphone-air')
    await tools.wait('phone-starting')
    await away(tools.a)
    await tools.shot('phone-starting')
  }],
  'phone-list-one': [{ ...PHONE, REMOTE_PHONES: 'one' }, async (tools) => {
    await openPhone(tools)
    await tools.click('phone-picker')
    await tools.click('phone-add')
    await tools.wait('phone-add-mac-android')
    await Bun.sleep(200)
    await tools.shot('phone-list-one')
    await tools.click('phone-add-mac-android')
    await tools.wait('phone-need')
    await away(tools.a)
    await tools.shot('phone-need-android')
    // The phone that is on is one pick away.
    await tools.click('phone-picker')
    await tools.click('phone-iphone-17-pro')
    await tools.wait('remote-picture-iphone-17-pro')
  }],
  'iphone-add': [{ ...PHONE, REMOTE_PHONES: 'none', SANDBOX_IPHONE: '1' }, async (tools) => {
    await openPhone(tools, 'phone-none')
    await tools.shot('iphone-none')
    await tools.click('phone-none-other')
    await tools.wait('sandbox-new-size-mac-6x12')
    await away(tools.a)
    await tools.shot('iphone-sheet')
    await tools.click('sandbox-new-create')
    await tools.wait('phone-starting')
    await away(tools.a)
    await tools.shot('iphone-starting')
  }],
  'iphone-menu': [{ ...PHONE, REMOTE_PHONES: 'one', SANDBOX_IPHONE: '1' }, async (tools) => {
    await openPhone(tools)
    await tools.click('phone-picker')
    await tools.click('phone-add')
    await tools.wait('phone-add-iphone')
    await Bun.sleep(200)
    await tools.shot('iphone-menu')
  }],
  'iphone-no-mac': [{ ...PHONE, REMOTE_PHONES: 'none', SANDBOX_IPHONE: 'no-mac' }, async (tools) => {
    await openPhone(tools, 'phone-none')
    await tools.click('phone-none-other')
    await tools.wait('sandbox-new-problem')
    await away(tools.a)
    await tools.shot('iphone-no-mac')
  }],
  'iphone-full': [{ ...PHONE, REMOTE_PHONES: 'none', SANDBOX_IPHONE: '1', REMOTE_IPHONE: 'full' }, async (tools) => {
    await openPhone(tools, 'phone-none')
    await tools.click('phone-none-other')
    await tools.wait('sandbox-new-size-mac-6x12')
    await tools.click('sandbox-new-create')
    await tools.wait('phone-problem')
    await away(tools.a)
    await tools.shot('iphone-full')
  }],
  'iphone-off': [{ ...PHONE, REMOTE_PHONES: 'cloud', SANDBOX_IPHONE: '1' }, async (tools) => {
    await openPhone(tools)
    await tools.click('phone-picker')
    await tools.wait('phone-cloud-2')
    await away(tools.a)
    await tools.shot('iphone-list')
    await tools.click('phone-cloud-2')
    await tools.wait('phone-off')
    await away(tools.a)
    await tools.shot('iphone-off')
  }],
  'phone-off': [{ ...PHONE, REMOTE_PHONES: 'off' }, async (tools) => { await openPhone(tools); await tools.shot('phone-off') }],
  'phone-blank': [{ ...PHONE, REMOTE_PHONES: 'one', REMOTE_PHONE: 'blank' }, async (tools) => { await openPhone(tools); await tools.shot('phone-blank') }],
  'phone-none': without('none'),
  'phone-need-xcode': without('xcode', 'phone-need', 'phone-need-xcode'),
  'phone-need-ios': without('ios', 'phone-need', 'phone-need-ios'),
  'phone-need-ios-installing': without('ios-installing', 'phone-need', 'phone-need-ios-installing'),
  'phone-installing': without('installing'),
  'phone-failed': without('failed'),
  'phone-looking': without('looking'),
  'phone-offline': without('offline'),
  'phone-tab': [{ ...THREAD, REMOTE_AGENT: 'waits' }, async (tools) => {
    const { a, click, shot, wait } = tools
    await openPhone(tools)
    await click('phone-more')
    await click('phone-open-tab')
    await wait('tab-phone:iphone-17-pro')
    await Bun.sleep(500)
    assert.equal(await a.getByTestId('phone-pane').count(), 1, 'it left the sidebar')
    await away(a)
    await shot('phone-tab')
    // Another phone from the + menu is another tab, so two stand side by side.
    await click('tabs-add-main')
    await click('tabs-add-phone')
    await wait('tab-phone:pixel')
    await a.call('keystrokes', { keys: process.platform === 'darwin' ? 'cmd-\\' : 'ctrl-\\' })
    await away(a)
    await shot('phone-two')
  }],
  'phone-float': [{ ...PHONE, REMOTE_AGENT: 'works' }, async (tools) => {
    const { a, click, shot, wait } = tools
    await openPhone(tools)
    await click('phone-more')
    await click('phone-float')
    await wait('phone-mini')
    await Bun.sleep(500)
    assert.equal(await a.getByTestId('phone-pane').count(), 0, 'it left the sidebar')
    await away(a)
    await shot('phone-float')
    // A click there doesn't take the phone from the agent.
    await click('remote-picture-iphone-17-pro')
    await a.getByTestId('phone-mini').hover()
    await wait('phone-mini-return')
    await shot('phone-float-hover')
    await click('phone-mini-return')
    await wait('phone-pane')
    await wait('remote-take-control')
    assert.equal(await a.getByTestId('phone-mini').count(), 0)
  }],
  'run-on': [{ SANDBOX_DEMO: 'used' }, async (tools) => {
    const { a, click, shot, wait } = tools
    await openPicker(tools)
    await click('place-instabox')
    await wait('sandbox-systems')
    await away(a)
    await shot('run-on-standard')
    await click('sandbox-system-omarchy')
    await click('sandbox-new-instabox-4x8')
    await away(a)
    await shot('run-on-omarchy-chip')
    assert.match(await a.getByTestId('machine-picker').textContent(), /instabox · Omarchy · 4 CPUs/)
    await openPicker(tools)
    await wait('sandbox-systems')
    await away(a)
    await shot('run-on-omarchy')
    // The arrows reach the systems, and a new sandbox that is the choice already changes at once.
    await a.call('keystrokes', { keys: 'right' })
    await Bun.sleep(200)
    assert.match(await a.getByTestId('machine-picker').textContent(), /instabox · t3os · /)
  }],
  'run-on-boat': [{ SANDBOX_DEMO: 'ready' }, async (tools) => { await openPicker(tools); await tools.click('place-boat'); await tools.wait('sandbox-new-boat-m'); await away(tools.a); assert.equal(await tools.a.getByTestId('sandbox-systems').count(), 0); await tools.shot('run-on-boat') }],
  'run-on-one-service': [{ SANDBOX_DEMO: 'used', SANDBOX_ONLY: 'instabox' }, async (tools) => { await openPicker(tools); await tools.click('place-instabox'); await tools.wait('sandbox-systems'); await away(tools.a); await tools.shot('run-on-one-service') }],
  'new-sandbox-android': [{ ...THREAD, REMOTE_PHONES: 'none' }, async (tools) => {
    await openPhone(tools, 'phone-none')
    await tools.click('phone-none-action')
    await tools.wait('sandbox-new-create')
    await away(tools.a)
    await tools.shot('new-sandbox-android')
  }],
  'new-sandbox': [{ SANDBOX_DEMO: 'used' }, async (tools) => {
    await tools.click('rail-sandboxes'); await tools.click('sandboxes-new'); await tools.wait('sandbox-new-create'); await away(tools.a)
    await tools.click('sandbox-new-service-instabox'); await away(tools.a)
    await tools.shot('new-sandbox-standard')
  }],
  // A thread on the computer itself, in a project with two sandboxes that have a desktop.
  'anywhere': [{ SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'local', REMOTE_DESKTOP: 'other', REMOTE_MORE: '1', SANDBOX_MACHINES: 'studio' }, async (tools) => {
    const { a, click, shot, wait } = tools
    const menu = async () => { await a.getByTestId('tab-chat').hover(); await click('tabs-add-main'); await wait('tabs-add-desktop') }
    await wait('tab-chat')
    await menu()
    await away(a)
    await shot('anywhere-menu')
    await click('tabs-add-desktop')
    await wait('tabs-add-desktop-i2')
    await Bun.sleep(300)
    await shot('anywhere-desktops')
    await a.getByTestId('tabs-add-cli').hover()
    await wait('tabs-add-cli-menu')
    await Bun.sleep(300)
    await shot('anywhere-agents')
    await click('tabs-add-pr')
    await wait('pr-picker-results')
    await away(a)
    await Bun.sleep(300)
    await shot('anywhere-pulls')
    await click('pr-picker-cancel')
    await menu()
    await click('tabs-add-desktop')
    await click('tabs-add-desktop-i2')
    await wait('desktop-pane')
    await wait('tab-desktop:i2')
    await away(a)
    await shot('anywhere-desktop')
    await menu()
    await click('tabs-add-desktop')
    await click('tabs-add-desktop-i3')
    await wait('desktop-asleep')
    await away(a)
    await shot('anywhere-asleep')
    await click('dock-toggle')
    await Bun.sleep(500)
    await click('dock-add')
    await wait('dock-open-pr')
    await away(a)
    await shot('anywhere-dock-menu')
  }],
  // With one there is nothing to choose.
  'anywhere-one': [{ SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'local', REMOTE_DESKTOP: 'free' }, async ({ a, click, wait }) => {
    await wait('tab-chat')
    await a.getByTestId('tab-chat').hover()
    await click('tabs-add-main')
    await wait('tabs-add-desktop')
    await click('tabs-add-desktop')
    await wait('desktop-pane')
    assert.equal(await a.getByTestId('tab-desktop:i2').count(), 1)
  }],
  'ways-in': [{ ...THREAD, REMOTE_DESKTOP: 'free' }, async (tools) => {
    const { a, click, shot, wait } = tools
    await wait('header-sandbox')
    await a.getByTestId('header-sandbox').hover()
    await Bun.sleep(900)
    await shot('ways-title-bar')
    await a.getByTestId('tab-chat').hover()
    await click('tabs-add-main')
    await wait('tabs-add-desktop')
    await away(a)
    await shot('ways-tab-menu')
    assert.equal(await a.getByTestId('tabs-add-pr').count(), 1)
    await a.call('keystrokes', { keys: 'escape' })
    await click('dock-toggle')
    await Bun.sleep(500)
    await click('dock-add')
    await wait('dock-open-desktop')
    await away(a)
    await shot('ways-dock-menu')
  }],
}

async function run(name: string, theme: string) {
  const [env, steps] = SCENES[name]!
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-remote-'))
  writeFileSync(path.join(scratch, 'ssh_config'), '')
  const f = await launchFixture(path.join(import.meta.dir, 'remote.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_APPEARANCE: theme, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
    KYBERN_SSH_CONFIG: path.join(scratch, 'ssh_config'), KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_WINDOW_SIZE: '1440x900', KYBERN_REMOTE_SCREENS: 'fixture', ...env,
  })
  const a = f.app
  const wait = (id: string) => a.getByTestId(id).waitFor({ timeoutMs: 8000 })
  const tools: Tools = {
    a, wait: async (id) => { await wait(id) },
    click: async (id) => {
      await wait(id)
      // An element is known a frame before it is painted.
      for (const end = Date.now() + 4000; ;) try { return await a.getByTestId(id).click() } catch (error) { if (Date.now() > end || !String(error).includes('painted')) throw error; await Bun.sleep(50) }
    },
    shot: async (file) => { await Bun.sleep(550); await a.screenshot({ path: path.join(out, `${file}-${theme}.png`) }); console.log(`shot ${file}-${theme}`) },
  }
  try {
    await a.getByTestId('app-ready').waitFor({ timeoutMs: 30_000 })
    await steps(tools)
  } catch (error) {
    await a.screenshot({ path: path.join(out, `failed-${name}-${theme}.png`) }).catch(() => {})
    console.error(`FAIL ${name}-${theme}`, String(error))
    throw error
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}

// Every scene has a window and a scratch directory of its own, so a few run side by side.
const asked = process.argv.slice(2)
const jobs = themes.flatMap((theme) => (asked.length ? asked : Object.keys(SCENES)).map((name) => () => run(name, theme)))
const failed: unknown[] = []
await Promise.all(Array.from({ length: Number(process.env.REMOTE_WINDOWS ?? 4) }, async () => { for (let job; (job = jobs.shift());) await job().catch((error) => { failed.push(error) }) }))
if (failed.length) { for (const error of failed) console.error(error); process.exit(1) }
console.log(`PASS remote: captures in ${out}`)
