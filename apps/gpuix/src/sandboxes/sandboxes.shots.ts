// Drives every sandbox surface on the fixture and captures it: `bun src/sandboxes/sandboxes.shots.ts [scene…]` (PNGs go to
// KYBERN_VERIFY_OUTPUT, else native/build/sandboxes; SANDBOX_THEMES and SANDBOX_SIZE choose the look). Needs the patched addon
// and a screen; every launch uses a scratch directory.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { agentScenes } from './agents.scenes.ts'
import { costScenes } from './cost.scenes.ts'
import { openSignIn, signInScenes } from './signIns.scenes.ts'
import { modelScenes } from './models.scenes.ts'
import { workScenes } from './work.scenes.ts'
import { ownerScenes } from './owner.scenes.ts'
import { pageScenes } from './page.scenes.ts'
import { systemScenes } from './systems.scenes.ts'
import { acquirePreviewUiLock } from '../../scripts/preview-ui-lock.ts'

const out = path.resolve(process.env.KYBERN_VERIFY_OUTPUT ?? 'native/build/sandboxes')
mkdirSync(out, { recursive: true })
const themes = (process.env.SANDBOX_THEMES ?? 'dark,light').split(',').filter(Boolean)
const tag = process.env.SANDBOX_TAG ? `-${process.env.SANDBOX_TAG}` : ''
/** A narrow composer shows the picker's logo without its words. */
const labels = !process.env.SANDBOX_SIZE
type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; type: (id: string, text: string) => Promise<void>; gone: (id: string) => Promise<void> }

async function run(theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-sandboxes-'))
  writeFileSync(path.join(scratch, 'ssh_config'), '')
  const f = await launchFixture(path.join(import.meta.dir, 'sandboxes.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_APPEARANCE: theme, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
    KYBERN_SSH_CONFIG: path.join(scratch, 'ssh_config'), KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_WINDOW_SIZE: process.env.SANDBOX_SIZE ?? '1180x820', ...env,
  })
  const a = f.app
  const tools: Tools = {
    a,
    /** Open a page and let its entrance end; the pointer leaves the rail, so its tooltip isn't in the picture. */
    page: async (id) => { await a.getByTestId(id).waitFor({ timeoutMs: 15_000 }); await a.getByTestId(id).click(); await a.mouse.move({ x: 640, y: 20 }); await Bun.sleep(450) },
    click: async (id) => { await a.getByTestId(id).waitFor({ timeoutMs: 15_000 }); await a.getByTestId(id).click() },
    shot: async (name) => { await Bun.sleep(550); await a.screenshot({ path: path.join(out, `${name}${tag}-${theme}.png`) }); console.log(`shot ${name}${tag}-${theme}`) },
    text: async (id) => { await a.getByTestId(id).waitFor({ timeoutMs: 15_000 }); return a.getByTestId(id).textContent() },
    type: async (id, text) => { await a.getByTestId(id).waitFor({ timeoutMs: 15_000 }); await a.getByTestId(id).click(); await a.getByTestId(id).fill(text) },
    gone: async (id) => { const until = Date.now() + 5000; while (await a.getByTestId(id).count()) { assert.ok(Date.now() < until, `${id} goes away`); await Bun.sleep(50) } },
  }
  try {
    await a.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    // Seen from another machine (`SANDBOX_OWNER`), the thread to open is in the merged list only: open it from the sidebar.
    if ((env.SANDBOX_OWNER ?? process.env.SANDBOX_OWNER) && env.SANDBOX_THREAD) { await tools.click(`thread-${env.SANDBOX_THREAD}`); await a.mouse.move({ x: 640, y: 20 }) }
    await steps(tools)
  } catch (error) {
    await a.screenshot({ path: path.join(out, `failed-${current}${tag}-${theme}.png`) }).catch(() => {})
    console.error(f.diagnostics())
    throw error
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}

/** Open the Run on picker, once the computer `id` is known. */
async function openPicker(a: App, click: Tools['click'], id?: string) {
  // The model chip arrives with the agents and moves this one over.
  await a.getByTestId('model-picker').waitFor({ timeoutMs: 15_000 })
  const place = async () => JSON.stringify(await a.getByTestId('machine-picker').bounds())
  for (let last = ''; last !== (last = await place());) await Bun.sleep(150)
  await click('machine-picker')
  await a.getByTestId(id ?? 'machine-picker-menu').waitFor({ timeoutMs: 15_000 })
  if (id === 'machine-studio' || id === 'machine-travel') await listed(a, id)
}

/** A machine's projects are read a moment after it. */
async function listed(a: App, id: string) {
  const until = Date.now() + 8000
  while (/add to this machine/.test(await a.getByTestId(id).textContent())) { assert.ok(Date.now() < until, `${id} has the project`); await Bun.sleep(50) }
}

const SCENES: Record<string, (theme: string) => Promise<void>> = {
  /** Nothing set up → a refused key → step 1 → the Claude sign-in → both done. */
  setup: (theme) => run(theme, { SANDBOX_DEMO: 'none' }, async ({ a, page, click, shot, text, type, gone }) => {
    await page('rail-sandboxes')
    await a.getByTestId('sandbox-connect-boat').waitFor({ timeoutMs: 15_000 })
    await shot('page-not-set-up')
    await click('sandbox-connect-boat')
    await a.getByTestId('sandbox-connect-field').waitFor()
    await shot('connect')
    await type('sandbox-connect-field', 'bad-key')
    await click('sandbox-connect-save')
    assert.match(await text('sandbox-connect-problem'), /Boat refused the API key/)
    await shot('connect-refused')
    await type('sandbox-connect-field', 'boat_made_up')
    await click('sandbox-connect-save')
    await gone('sandbox-connect')
    await a.getByTestId('sandbox-sign-in-claude-code').waitFor()
    await shot('page-step-1-done')
    await click('sandbox-sign-in-claude-code')
    await a.getByTestId('sandbox-sign-in-start').waitFor()
    await shot('sign-in-claude')
    await click('sandbox-sign-in-start')
    // The fixture is a daemon on another computer as far as the app knows, so the page ends with a code.
    await a.getByTestId('sandbox-sign-in-code').waitFor()
    await shot('sign-in-claude-waiting')
    await type('sandbox-sign-in-code', 'wrong')
    await shot('sign-in-claude-code')
    await click('sandbox-sign-in-send')
    await type('sandbox-sign-in-code', 'right')
    await click('sandbox-sign-in-send')
    // It closes by itself: the step behind it is checked.
    await gone('sandbox-sign-in')
    await a.getByTestId('sandboxes-start').waitFor()
    await shot('page-set-up')
    await click('sandboxes-start')
    await a.getByTestId('sandbox-new-create').waitFor()
  }),
  /** instabox without a key to copy: the code while the browser has it, then the row shows the account. */
  'connect-browser': async (theme) => {
    const canceled = path.join(tmpdir(), `canceled-${theme}.txt`)
    rmSync(canceled, { force: true })
    await run(theme, { SANDBOX_DEMO: 'none', SANDBOX_CONNECT: 'wait', SANDBOX_SENT: canceled }, async ({ a, page, click, shot, text, gone }) => {
      await page('rail-sandboxes')
      await click('sandbox-connect-instabox')
      await a.getByTestId('sandbox-connect-start').waitFor()
      await shot('connect-browser')
      await click('sandbox-connect-start')
      assert.match(await text('sandbox-connect-code'), /KFXR-7Q2M/)
      assert.equal(await a.getByTestId('sandbox-connect-start').count(), 0, 'one thing to do at a time')
      await shot('connect-browser-waiting')
      // Leaving stops it on the daemon too.
      await click('sandbox-connect-cancel')
      await gone('sandbox-connect')
      const until = Date.now() + 5000
      while (!existsSync(canceled)) { assert.ok(Date.now() < until, 'the request is cancelled'); await Bun.sleep(50) }
      // Return is the main action, and Escape leaves while the browser has the next step.
      await click('sandbox-connect-instabox')
      await a.getByTestId('sandbox-connect-start').waitFor()
      await Bun.sleep(500)
      await a.call('keystrokes', { keys: 'enter' })
      await a.getByTestId('sandbox-connect-waiting').waitFor()
      await a.getByTestId('sandbox-connect-code').waitFor()
      await a.call('keystrokes', { keys: 'escape' })
      await gone('sandbox-connect')
      // The second way is a field, and it has a way back.
      await click('sandbox-connect-instabox')
      await click('sandbox-connect-key')
      await a.getByTestId('sandbox-connect-field').waitFor()
      await shot('connect-browser-key')
      await click('sandbox-connect-browser')
      await a.getByTestId('sandbox-connect-start').waitFor()
    })
    rmSync(canceled, { force: true })
  },
  'connect-browser-done': (theme) => run(theme, { SANDBOX_DEMO: 'none' }, async ({ a, page, click, shot, text, gone }) => {
    await page('rail-settings')
    await click('settings-tab-sandboxes')
    await click('sandbox-service-instabox-connect')
    await click('sandbox-connect-start')
    await a.getByTestId('sandbox-connect-code').waitFor()
    const until = Date.now() + 15_000
    while (await a.getByTestId('sandbox-connect').count()) { assert.ok(Date.now() < until, 'the sheet closes by itself'); await Bun.sleep(100) }
    await gone('sandbox-connect')
    assert.match(await text('sandbox-service-instabox'), /sam@acme\.example/)
    await shot('connect-browser-done')
  }),
  'connect-browser-checking': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_CONNECT: 'checking' }, async ({ a, page, click, shot }) => {
    await page('rail-sandboxes')
    await click('sandbox-connect-instabox')
    await click('sandbox-connect-start')
    await a.getByText('Checking the account…').waitFor({ timeoutMs: 15_000 })
    await shot('connect-browser-checking')
  }),
  ...Object.fromEntries((['denied', 'expired', 'limited', 'offline'] as const).map((end) => [`connect-browser-${end}`, (theme: string) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_CONNECT: end }, async ({ a, page, click, shot }) => {
    await page('rail-sandboxes')
    await click('sandbox-connect-instabox')
    await click('sandbox-connect-start')
    await a.getByTestId('sandbox-connect-problem').waitFor({ timeoutMs: 15_000 })
    await shot(`connect-browser-${end}`)
    // The button in the problem starts over.
    await click('sandbox-connect-again')
    await a.getByTestId('sandbox-connect-waiting').waitFor()
  })])),
  'sign-in-failed': (theme) => run(theme, { SANDBOX_DEMO: 'service', SANDBOX_FLOW: 'fail' }, async ({ a, page, click, shot }) => {
    await page('rail-sandboxes')
    await click('sandbox-sign-in-claude-code')
    await click('sandbox-sign-in-start')
    await a.getByTestId('sandbox-sign-in-problem').waitFor({ timeoutMs: 8000 })
    await shot('sign-in-claude-failed')
    await click('sandbox-sign-in-again')
    await a.getByTestId('sandbox-sign-in-code').waitFor()
  }),
  empty: (theme) => run(theme, { SANDBOX_DEMO: 'ready' }, async ({ a, page, click, shot }) => {
    await page('rail-sandboxes')
    await a.getByTestId('sandboxes-new').waitFor({ timeoutMs: 15_000 })
    await shot('page-empty')
  }),
  settings: (theme) => run(theme, { SANDBOX_DEMO: 'used' }, async ({ a, page, click, shot, gone }) => {
    await page('rail-settings')
    await page('settings-tab-sandboxes')
    await a.getByTestId('sandbox-service-boat').waitFor({ timeoutMs: 15_000 })
    await shot('settings')
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -2000)
    await shot('settings-github')
    if (process.env.SANDBOX_SIZE) return
    await a.mouse.wheel({ x: 700, y: 400 }, 0, 2000)
    await Bun.sleep(300)
    await click('sandbox-service-boat-menu')
    await click('sandbox-service-boat-disconnect')
    await a.getByTestId('sandbox-disconnect-confirm').waitFor()
    await shot('disconnect')
    await click('sandbox-disconnect-cancel')
    await gone('sandbox-disconnect-confirm')
    // The month's cost stands above the agents.
    await a.mouse.wheel({ x: 700, y: 400 }, 0, -400)
    await Bun.sleep(300)
    await click('sandbox-agent-codex-menu')
    await click('sandbox-agent-codex-again')
    await a.getByTestId('sandbox-account-save').waitFor()
    await shot('sign-in-codex')
    await click('sandbox-account-cancel')
    await openSignIn({ a, click }, 'pi')
    await a.getByTestId('sandbox-agent-key-field').waitFor()
    await shot('sign-in-key')
  }),
  /** Long names keep the number at their end, in the list and in the chip. */
  'picker-long-names': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_NAMES: 'long' }, async ({ a, click, shot, text, gone }) => {
    await openPicker(a, click, 'place-boat')
    await click('place-boat')
    await a.getByTestId('sandbox-join-b1').waitFor()
    await shot('picker-long-names')
    if (labels) for (const [id, number] of [['b1', 1], ['b2', 2], ['b4', 3]] as const) assert.match(await text(`sandbox-join-${id}`), new RegExp(`^acme-\\S+…\\S+-${number}`))
    await click('sandbox-join-b1')
    await gone('machine-picker-menu')
    if (labels) assert.match((await text('machine-picker')).trim(), /^acme-\S+…\S+-1$/)
    await shot('picker-long-name-joined')
  }),
  /** The Run on picker: the current choice first, then a service’s sizes, by pointer and by keys. */
  picker: (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_MACHINES: 'studio' }, async ({ a, click, shot, text, gone }) => {
    await openPicker(a, click, 'machine-studio')
    await shot('picker')
    const opened = await a.getByTestId('machine-picker-menu').bounds()
    await click('place-boat')
    await a.getByTestId('sandbox-new-boat-m').waitFor()
    await shot('picker-service')
    const service = await a.getByTestId('machine-picker-menu').bounds()
    assert.ok(service.height > opened.height && Math.abs(service.y + service.height - opened.y - opened.height) < 1, 'it grows upward from the chip')
    await click('place-machines')
    await Bun.sleep(400)
    assert.deepEqual(await a.getByTestId('machine-picker-menu').bounds(), opened, 'and is as small as before with the machines again')
    await click('place-boat')
    // The panel glides to its height for a moment.
    await Bun.sleep(400)
    await click('sandbox-new-boat-m')
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'Boat · 4 CPUs')
    assert.equal(await a.getByTestId('tray-workspace').count(), 0, 'a sandbox has a checkout of its own')
    await shot('picker-chosen')
    await click('machine-picker')
    await click('place-instabox')
    await a.getByTestId('sandbox-new-instabox-2x4').waitFor()
    await shot('picker-sizes')
    for (let i = 0; i < 3; i++) await a.call('keystrokes', { keys: 'down' })
    await shot('picker-sizes-keys')
    await a.call('keystrokes', { keys: 'enter' })
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'acme-web-5')
    await shot('picker-joined')
    await click('machine-picker')
    await shot('picker-open-on-joined')
    const list = await a.getByTestId('run-on-pane').bounds(), joined = await a.getByTestId('sandbox-join-i2').bounds()
    assert.ok(joined.y >= list.y && joined.y + joined.height <= list.y + list.height, 'the current choice is in view, however far down')
  }),
  /** Only the keyboard: open, look at every place, choose. */
  'picker-keyboard': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_MACHINES: 'studio' }, async ({ a, click, shot, text, gone }) => {
    await openPicker(a, click, 'machine-studio')
    const press = (keys: string) => a.call('keystrokes', { keys })
    await press('left')
    await shot('picker-keys-rail')
    await press('down')
    await a.getByTestId('sandbox-new-boat-m').waitFor()
    await shot('picker-keys-service')
    await press('escape')
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'This computer', 'looking around chose nothing')
    await press('enter')
    await a.getByTestId('machine-picker-menu').waitFor()
    await press('down'); await press('enter')
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'SStudio PC')
    await press('enter')
    await a.getByTestId('machine-picker-menu').waitFor()
    await press('tab'); await press('down'); await press('enter'); await press('up'); await press('enter')
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'Boat · 2 CPUs')
    await shot('picker-keys-chosen')
  }),
  /** Every state a computer can be in. */
  'picker-computers': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_MACHINES: 'studio,build,travel' }, async ({ a, click, shot, text, gone }) => {
    await openPicker(a, click, 'machine-travel')
    await Bun.sleep(5000)
    await shot('picker-computers')
    await click('machine-travel')
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'TTravel laptop')
    // How it runs there is the tray's own chip.
    await click('tray-workspace')
    await shot('picker-tray-checkout')
    await a.call('keystrokes', { keys: 'escape' })
    // Sandboxes are still on offer, and one of them brings the chat back to this computer.
    await click('machine-picker')
    await click('place-boat')
    await Bun.sleep(400)
    await click('sandbox-new-boat-s')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'Boat · 2 CPUs')
    await gone('tray-workspace')
    await click('machine-picker')
    await click('place-machines')
    await shot('picker-machines-from-sandbox')
    await click('machine-studio')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'SStudio PC', 'a machine takes the chat out of the sandbox')
    await a.getByTestId('tray-workspace').waitFor()
    // The one without the project opens its setup and is not chosen.
    await click('machine-picker')
    await click('machine-build')
    await gone('machine-picker-menu')
    await shot('picker-missing-project')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'SStudio PC')
  }),
  /** Eight machines. */
  'picker-many': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_MACHINES: 'studio,build,travel,mini,rack,office,lab' }, async ({ a, click, shot, text, gone }) => {
    await openPicker(a, click, 'machine-studio')
    for (const id of ['travel', 'mini', 'rack', 'office', 'lab']) await listed(a, `machine-${id}`)
    await shot('picker-many')
    for (let i = 0; i < 7; i++) await a.call('keystrokes', { keys: 'down' })
    await shot('picker-many-keys')
    await a.call('keystrokes', { keys: 'enter' })
    await gone('machine-picker-menu')
  }),
  /** What is sent: a new one with its size, or the sandbox that is joined. */
  'picker-send': async (theme) => {
    const sent = path.join(tmpdir(), `sent-${theme}.json`)
    for (const [row, sandbox] of [['sandbox-new-boat-s', { service: 'boat', size: 's', new: true }], ['sandbox-join-b4', { service: 'boat', box_id: 'b4' }]] as const) {
      rmSync(sent, { force: true })
      await run(theme, { SANDBOX_DEMO: 'used', SANDBOX_SENT: sent }, async ({ a, click }) => {
        await openPicker(a, click)
        await click('place-boat')
        await Bun.sleep(400)
        await click(row)
        await a.getByTestId('composer').fill('Move the image pipeline to workers')
        await a.getByTestId('composer').press('enter')
        const until = Date.now() + 8000
        while (!existsSync(sent)) { assert.ok(Date.now() < until, 'the thread is created'); await Bun.sleep(50) }
        const params = JSON.parse(readFileSync(sent, 'utf8')) as { sandbox: unknown; use_worktree: boolean }
        assert.deepEqual([params.sandbox, params.use_worktree], [sandbox, false])
      })
    }
    rmSync(sent, { force: true })
  },
  /** Without a project there is only the computer to choose. */
  'picker-free-chat': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_MACHINES: 'studio,travel' }, async ({ a, click, shot, text, gone }) => {
    await click('heading-project')
    await click('heading-project-free')
    await click('machine-picker')
    await a.getByTestId('machine-studio').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(5000)
    await shot('picker-free-chat')
    await click('machine-studio')
    await gone('machine-picker-menu')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'SStudio PC')
  }),
  /** A task's run stays on this computer: the picker leaves. */
  'picker-task': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_TASK: '1' }, async ({ a, click, shot, gone }) => {
    await a.getByTestId('machine-picker').waitFor({ timeoutMs: 15_000 })
    await a.getByText('Paginate the order list').click()
    await a.getByTestId('draft-attached-task').waitFor()
    await a.getByTestId('tray-workspace').waitFor()
    assert.equal(await a.getByTestId('machine-picker').count(), 0)
    await shot('picker-task-attached')
    await click('draft-attached-task-remove')
    await a.getByTestId('machine-picker').waitFor()
  }),
  'picker-setup': (theme) => run(theme, { SANDBOX_DEMO: 'none' }, async ({ a, click, shot }) => {
    await a.getByTestId('machine-picker').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('composer').fill('Move the image pipeline to workers')
    await openPicker(a, click)
    await a.getByTestId('sandbox-setup').waitFor()
    await shot('picker-not-set-up')
    await click('sandbox-setup')
    await a.getByTestId('sandbox-connect-boat').waitFor()
    await shot('picker-setup')
  }),
  'picker-no-sizes': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_SIZES: 'none' }, async ({ a, click, shot, text }) => {
    await openPicker(a, click)
    await click('place-boat')
    await shot('picker-no-sizes')
    await click('sandbox-new-boat')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'Boat · New sandbox')
  }),
  /** A daemon from before sandboxes: computers only. */
  'picker-old-daemon': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_OFF: '1', SANDBOX_MACHINES: 'studio' }, async ({ a, click, shot }) => {
    await openPicker(a, click, 'machine-studio')
    await shot('picker-old-daemon')
  }),
  'picker-plain-folder': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_OFF: '1', SANDBOX_PROJECT: 'plain', SANDBOX_MACHINES: 'build' }, async ({ a, click, shot }) => {
    await openPicker(a, click, 'machine-build')
    await shot('picker-plain-folder')
  }),
  'picker-group': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_PROJECT: 'group', SANDBOX_MACHINES: 'build' }, async ({ a, click, shot, text }) => {
    await openPicker(a, click, 'machine-build')
    await shot('picker-group')
    await click('place-boat')
    await Bun.sleep(400)
    await click('sandbox-new-boat-m')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'Boat · 4 CPUs')
    // Every repository comes along, so there is a branch to choose for each and none to leave out.
    assert.equal(await a.getByTestId('tray-repos').count(), 0)
    await click('tray-branch')
    await shot('picker-group-sandbox')
  }),
  /** The sandbox made with New sandbox is the project's own: a chat that wants one goes there, and another can be picked. */
  'picker-ahead': (theme) => run(theme, { SANDBOX_DEMO: 'ready', SANDBOX_CONNECTED: 'both', SANDBOX_AHEAD: 'ready' }, async ({ a, click, shot, text }) => {
    await openPicker(a, click, 'place-instabox')
    await click('place-instabox')
    await a.getByTestId('sandbox-join-ahead').waitFor()
    assert.match(await text('sandbox-join-ahead'), /acme-web-3.*Asleep/s)
    await shot('picker-ahead')
    await click('sandbox-join-ahead')
    if (labels) assert.equal((await text('machine-picker')).trim(), 'acme-web-3')
    await shot('picker-ahead-chosen')
  }),
  /** Studio PC has the project and this computer doesn't: the sandbox is made there, under that machine's id of it. */
  'new-sandbox-away': async (theme) => {
    const sent = path.join(tmpdir(), `sent-new-${theme}-${process.pid}.json`)
    rmSync(sent, { force: true })
    await run(theme, { SANDBOX_DEMO: 'used', SANDBOX_OWNER: 'studio', SANDBOX_ONLY_THERE: 'api', SANDBOX_SENT: sent }, async ({ a, page, click, gone }) => {
      await page('rail-sandboxes')
      await click('sandboxes-new')
      await click('sandbox-new-project-trigger')
      await click('sandbox-new-project-option-api')
      await click('sandbox-new-service-boat')
      await click('sandbox-new-size-m')
      await click('sandbox-new-create')
      await gone('sandbox-new-create')
    })
    assert.deepEqual(JSON.parse(readFileSync(sent, 'utf8')), { project_id: 'api', service: 'boat', size: 'm', daemon: 'studio' })
    rmSync(sent, { force: true })
  },
  /** A daemon that can't hold a group yet: its computers only. */
  'picker-group-old-daemon': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_PROJECT: 'group', SANDBOX_MACHINES: 'build', SANDBOX_OLD: '1' }, async ({ a, click, shot }) => {
    await openPicker(a, click, 'machine-build')
    assert.equal(await a.getByTestId('place-boat').count(), 0)
    await shot('picker-group-old-daemon')
  }),
  /** One computer and no sandboxes: the tray's Checkout chip, as before. */
  'picker-alone': (theme) => run(theme, { SANDBOX_DEMO: 'none', SANDBOX_OFF: '1' }, async ({ a, click, shot }) => {
    await click('tray-workspace')
    assert.equal(await a.getByTestId('machine-picker').count(), 0)
    await shot('picker-alone')
  }),
  /** The model picker in the same window, to compare the two. */
  'picker-model': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_MACHINES: 'studio' }, async ({ click, shot }) => {
    await click('model-picker')
    await shot('model-picker')
  }),
  /** Seen from another machine: this computer's Kybern is from before sandboxes, and Studio PC keeps threads in them. */
  'owner-old-here': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_OWNER: 'studio', SANDBOX_OFF: '1' }, async ({ a, page, shot }) => {
    await page('rail-sandboxes')
    await a.getByTestId('sandbox-row-b1').waitFor({ timeoutMs: 15_000 })
    assert.equal(await a.getByTestId('sandboxes-new').count(), 0, 'this computer starts none')
    await shot('owner-old-here')
  }),
  starting: (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'starting' }, async ({ a, shot }) => {
    await a.getByTestId('sandbox-line').waitFor({ timeoutMs: 15_000 })
    await shot('thread-starting')
  }),
  /** Skills on their way with a count, and two messages that wait: one line, no clock, the second message queued. */
  'starting-skills': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'starting', SANDBOX_STEP: 'copying_skills', SANDBOX_PROGRESS: '40/190', SANDBOX_QUEUED: '2' }, async ({ a, shot, text }) => {
    await a.getByTestId('sandbox-line').waitFor({ timeoutMs: 15_000 })
    assert.match(await text('sandbox-line'), /Copying your skills… 40 of 190/)
    await shot('thread-starting-skills')
  }),
  asleep: (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'asleep' }, async ({ a, shot }) => {
    await a.getByTestId('composer-sandbox').waitFor({ timeoutMs: 15_000 })
    await shot('thread-asleep')
  }),
  failed: (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'failed' }, async ({ a, shot }) => {
    await a.getByTestId('sandbox-try-again').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(800)
    await shot('thread-failed')
  }),
  'card-env': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'starting', SANDBOX_CARD: 'env' }, async ({ a, shot }) => {
    await a.getByTestId('sandbox-env-panel').waitFor({ timeoutMs: 15_000 })
    await shot('card-env-files')
  }),
  'card-setup': (theme) => run(theme, { SANDBOX_DEMO: 'used', SANDBOX_THREAD: 'starting', SANDBOX_CARD: 'setup' }, async ({ a, shot }) => {
    await a.getByTestId('sandbox-setup-panel').waitFor({ timeoutMs: 15_000 })
    await shot('card-setup-steps')
  }),
}

Object.assign(SCENES, agentScenes(run), costScenes(run), signInScenes(run), modelScenes(run), workScenes(run), ownerScenes(run), pageScenes(run), systemScenes(run, openPicker))
const wanted = process.argv.slice(2)
/** `SANDBOX_KEEP_GOING=1` runs every scene and lists those that failed, to compare a whole run. */
const failed: string[] = []
/** The scene that runs, for the name of the picture of its failure. */
let current = ''
const release = acquirePreviewUiLock()
try {
  for (const theme of themes) for (const [name, scene] of Object.entries(SCENES)) if (!wanted.length || wanted.includes(name)) {
    current = name
    try { await scene(theme) } catch (error) { if (!process.env.SANDBOX_KEEP_GOING) throw error; failed.push(`${name}-${theme}: ${(error as Error).message.split('\n')[0]}`) }
  }
  if (failed.length) { console.error(`FAIL sandboxes:\n${failed.join('\n')}`); process.exitCode = 1 } else console.log(`PASS sandboxes: captures in ${out}`)
} finally { release() }
