// Which system a new sandbox runs, for `sandboxes.shots.ts`: chosen in the Run on picker, remembered for the project, sent with
// the thread, and with Android in the New sandbox sheet of the Sandboxes page.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { launchFixture } from '../requests/harness.ts'

type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { a: App; page: (id: string) => Promise<void>; click: (id: string) => Promise<void>; shot: (name: string) => Promise<void>; text: (id: string) => Promise<string>; gone: (id: string) => Promise<void> }
type Run = (theme: string, env: Record<string, string>, steps: (tools: Tools) => Promise<void>) => Promise<void>

const USED = { SANDBOX_DEMO: 'used' }

export function systemScenes(run: Run, openPicker: (a: App, click: Tools['click'], id?: string) => Promise<void>): Record<string, (theme: string) => Promise<void>> {
  const instabox = async ({ a, click }: Tools) => {
    await openPicker(a, click)
    await click('place-instabox')
    await a.getByTestId('sandbox-systems').waitFor()
    await a.mouse.move({ x: 640, y: 20 })
    // The panel glides to its height for a moment.
    await Bun.sleep(400)
  }
  const chip = async ({ text }: Tools) => (await text('machine-picker')).trim()
  /** What a call sent; the fixture writes it. */
  const sent = async (file: string) => {
    const until = Date.now() + 8000
    while (!existsSync(file)) { assert.ok(Date.now() < until, 'it is sent'); await Bun.sleep(50) }
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  }
  return {
    /** Standard costs the clicks it always did. Omarchy is named, stays for the project's next chat, and is what the thread asks for. */
    'systems-picker': async (theme) => {
      const file = path.join(tmpdir(), `sent-system-${theme}.json`)
      rmSync(file, { force: true })
      await run(theme, { ...USED, SANDBOX_SYSTEM: 'omarchy', SANDBOX_SENT: file }, async (tools) => {
        const { a, click, shot, gone } = tools
        await instabox(tools)
        await shot('systems-picker')
        await click('sandbox-new-instabox-4x8')
        await gone('machine-picker-menu')
        assert.equal(await chip(tools), 'instabox · 4 CPUs')
        await instabox(tools)
        await click('sandbox-system-omarchy')
        await click('sandbox-new-instabox-8x16')
        await gone('machine-picker-menu')
        assert.equal(await chip(tools), 'instabox · Omarchy · 8 CPUs')
        await shot('systems-chip')
        // The keys reach the systems, and the new sandbox that is chosen already changes at once.
        await instabox(tools)
        await shot('systems-picker-omarchy')
        await a.call('keystrokes', { keys: 'right' })
        await Bun.sleep(200)
        assert.equal(await chip(tools), 'instabox · t3os · 8 CPUs')
        await a.call('keystrokes', { keys: 'left' })
        await a.call('keystrokes', { keys: 'escape' })
        await gone('machine-picker-menu')
        // On the computer for one chat: the project's system is still there afterwards.
        await openPicker(a, click)
        await click('place-machines')
        await gone('machine-picker-menu')
        assert.equal(await chip(tools), 'This computer')
        await instabox(tools)
        await click('sandbox-new-instabox-4x8')
        await gone('machine-picker-menu')
        assert.equal(await chip(tools), 'instabox · Omarchy · 4 CPUs')
        await a.getByTestId('composer').fill('Move the image pipeline to workers')
        await a.getByTestId('composer').press('enter')
        assert.deepEqual((await sent(file)).sandbox, { service: 'instabox', size: '4x8', system: 'omarchy', new: true })
      })
      rmSync(file, { force: true })
    },
    /** A daemon from before systems, and a service with one: nothing to choose. */
    'systems-none': async (theme) => {
      await run(theme, { ...USED, SANDBOX_OLD: '1' }, async ({ a, click, shot }) => {
        await openPicker(a, click)
        await click('place-instabox')
        await a.getByTestId('sandbox-new-instabox-4x8').waitFor()
        assert.equal(await a.getByTestId('sandbox-systems').count(), 0)
        await shot('systems-old-daemon')
      })
      await run(theme, USED, async ({ a, click, shot }) => {
        await openPicker(a, click)
        await click('place-boat')
        await a.getByTestId('sandbox-new-boat-m').waitFor()
        assert.equal(await a.getByTestId('sandbox-systems').count(), 0)
        await shot('systems-boat')
      })
    },
    /** New sandbox: Android is there too, without the size it doesn't run on, and its row says what it runs. */
    'systems-new': async (theme) => {
      const file = path.join(tmpdir(), `made-system-${theme}.json`)
      rmSync(file, { force: true })
      await run(theme, { ...USED, SANDBOX_SYSTEM: 'omarchy', SANDBOX_SENT: file }, async (tools) => {
        const { a, page, click, shot, text, gone } = tools
        await page('rail-sandboxes')
        await a.getByTestId('sandbox-row-i3').waitFor({ timeoutMs: 15_000 })
        assert.match(await text('sandbox-row-i3'), /Omarchy · 4 CPUs, 8 GB/)
        await shot('systems-page')
        await click('sandboxes-new')
        await click('sandbox-new-service-instabox')
        await a.getByTestId('sandbox-systems').waitFor()
        await shot('systems-new')
        await click('sandbox-new-size-2x4')
        // By keys, from Standard to the last one.
        for (let i = 0; i < 4; i++) await a.getByTestId('sandbox-systems').press('right')
        assert.equal(await a.getByTestId('sandbox-new-size-2x4').count(), 0)
        await shot('systems-new-android')
        await click('sandbox-new-create')
        await gone('sandbox-new-create')
        const { service, size, system } = await sent(file)
        assert.deepEqual({ service, size, system }, { service: 'instabox', size: '4x8', system: 'android' })
        await a.getByTestId('sandbox-row-made-1').waitFor()
        assert.match(await text('sandbox-row-made-1'), /Android · 4 CPUs, 8 GB · acme-web/)
        await shot('systems-new-row')
      })
      rmSync(file, { force: true })
      await run(theme, { ...USED, SANDBOX_CREATE: 'system' }, async ({ a, page, click, shot, text }) => {
        await page('rail-sandboxes')
        await click('sandboxes-new')
        await click('sandbox-new-service-instabox')
        await click('sandbox-system-android')
        await click('sandbox-new-create')
        await a.getByTestId('sandbox-new-problem').waitFor()
        assert.match(await text('sandbox-new-problem'), /instabox allows no more Android sandboxes/)
        await shot('systems-new-refused')
      })
    },
  }
}
