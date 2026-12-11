// Drives Settings → Tools across machines on the fixture's machines and captures each state: `bun src/mcp/tools.shots.ts`
// (PNGs go to KYBERN_VERIFY_OUTPUT, else native/build/tools). Needs the patched addon and a screen; every launch uses a
// scratch directory. One machine shows no chip; with several, the chip picks fedora (its servers, the Mac's under "From your
// other machines"), lists studio as offline, and pi-box asks for an update.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { acquirePreviewUiLock } from '../../scripts/preview-ui-lock.ts'

const out = path.resolve(process.env.KYBERN_VERIFY_OUTPUT ?? 'native/build/tools')
mkdirSync(out, { recursive: true })
const release = acquirePreviewUiLock()
const themes = (process.env.TOOLS_THEMES ?? 'dark,light').split(',').filter(Boolean)

type App = Awaited<ReturnType<typeof launchFixture>>['app']
async function run(theme: string, env: Record<string, string>, steps: (a: App, shot: (name: string) => Promise<void>) => Promise<void>) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-tools-'))
  const f = await launchFixture(path.join(import.meta.dir, 'tools.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_APPEARANCE: theme, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch,
    KYBERN_GPUIX_CREDENTIALS_DIR: scratch, KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_WINDOW_SIZE: '1280x880', ...env,
  })
  const shot = async (name: string) => { await Bun.sleep(600); await f.app.screenshot({ path: path.join(out, `${name}-${theme}.png`) }); console.log(`shot ${name}-${theme}`) }
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await f.app.getByTestId('rail-settings').click()
    await f.app.getByTestId('settings-tab-integrations').waitFor({ timeoutMs: 20_000 })
    // Settings may still be rising in when the first click lands: click until the Tools page shows.
    for (let i = 0; !(await f.app.getByTestId('mcp-gateway-row').count()); i++) {
      assert.ok(i < 20, 'Settings → Tools opens')
      await f.app.getByTestId('settings-tab-integrations').click()
      await Bun.sleep(500)
    }
    await steps(f.app, shot)
  } catch (error) {
    await f.app.screenshot({ path: path.join(out, `failed-${theme}.png`) }).catch(() => {})
    console.error(f.diagnostics())
    throw error
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}

const until = async (check: () => Promise<boolean>, what: string, ms = 20_000) => {
  const deadline = Date.now() + ms
  while (!await check()) { assert.ok(Date.now() < deadline, what); await Bun.sleep(150) }
}

try {
  for (const theme of themes) {
    await run(theme, { TOOLS_DEMO_SINGLE: '1' }, async (a, shot) => {
      await a.getByTestId('mcp-server-linear').waitFor({ timeoutMs: 30_000 })
      assert.equal(await a.getByTestId('mcp-machine').count(), 0, 'one machine: no chip')
      await shot('tools-one-machine')
    })
    await run(theme, {}, async (a, shot) => {
      const click = async (id: string) => { await a.getByTestId(id).waitFor({ timeoutMs: 20_000 }); await a.getByTestId(id).click() }
      await a.getByTestId('mcp-server-linear').waitFor({ timeoutMs: 30_000 })
      await a.getByTestId('mcp-machine').waitFor({ timeoutMs: 20_000 })
      assert.match(await a.getByTestId('mcp-machine').textContent(), /MacBook Pro \(this computer\)/)
      await shot('tools-here')
      await click('mcp-machine')
      await a.getByTestId('mcp-machine-studio').waitFor({ timeoutMs: 10_000 })
      await until(async () => /studio is offline/.test(await a.getByTestId('mcp-machine-studio').textContent()), 'studio is listed as offline')
      await shot('tools-menu')
      await click('mcp-machine-fedora')
      await a.getByTestId('mcp-server-sentry').waitFor({ timeoutMs: 20_000 })
      assert.equal(await a.getByTestId('mcp-server-linear').count(), 0, 'fedora’s list replaces this computer’s')
      await a.getByTestId('mcp-peer-MacBook Pro-linear').waitFor({ timeoutMs: 10_000 })
      await a.getByTestId('mcp-server-sign-in-sentry').waitFor()
      await shot('tools-fedora')
      // A change on fedora lands there: its switch off, then on again.
      await click('mcp-gateway-switch')
      await until(async () => (await a.getByTestId('mcp-server-sentry').count()) === 0, 'the gateway turns off on fedora')
      await click('mcp-gateway-switch')
      await a.getByTestId('mcp-server-sentry').waitFor({ timeoutMs: 20_000 })
      await click('mcp-machine')
      await click('mcp-machine-old')
      await a.getByTestId('mcp-machine-update').waitFor({ timeoutMs: 20_000 })
      assert.match(await a.getByTestId('mcp-machine-update').textContent(), /Update Kybern/)
      await shot('tools-old')
      // Back to this computer for the next launch.
      await click('mcp-machine')
      await click('mcp-machine-mac')
      await a.getByTestId('mcp-server-linear').waitFor({ timeoutMs: 20_000 })
    })
  }
  console.log(`PASS tools: captures in ${out}`)
} finally { release() }
