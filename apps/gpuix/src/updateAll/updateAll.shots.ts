// Drives "Update all" on the fixture's four machines and captures each step:
// `bun src/updateAll/updateAll.shots.ts` (PNGs go to KYBERN_VERIFY_OUTPUT, else native/build/update-all). Needs the patched addon
// and a screen; every launch uses a scratch directory. UPDATE_ALL_THEMES and UPDATE_ALL_PARTS pick some of it.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { acquirePreviewUiLock } from '../../scripts/preview-ui-lock.ts'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.KYBERN_VERIFY_OUTPUT ?? 'native/build/update-all')
mkdirSync(out, { recursive: true })
const release = acquirePreviewUiLock()
const themes = (process.env.UPDATE_ALL_THEMES ?? 'dark,light').split(',').filter(Boolean)
const parts = (process.env.UPDATE_ALL_PARTS ?? 'run,restart,pages,current,old').split(',')
type App = Awaited<ReturnType<typeof launchFixture>>['app']

async function until<T>(read: () => Promise<T | false | undefined>, what: string, ms = 8_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await read().catch(() => undefined)
    if (value) return value
    assert.ok(Date.now() < end, `timed out: ${what}`)
    await Bun.sleep(100)
  }
}

interface Stage { app: App; click: (id: string) => Promise<void>; text: (id: string) => Promise<string>; says: (id: string, part: string | RegExp) => Promise<unknown>; gone: (id: string) => Promise<unknown>; shot: (name: string) => Promise<void>; control: (patches?: object) => Promise<string[]>; ended: () => boolean }
async function stage(theme: string, scenario: string, scratch: string, steps: (s: Stage) => Promise<void>) {
  const f = await launchFixture(path.join(import.meta.dir, 'updateAll.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_OPAQUE: '1', KYBERN_APPEARANCE: theme, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: scratch, KYBERN_GPUIX_CREDENTIALS_DIR: scratch,
    KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_WINDOW_SIZE: '1100x760', UPDATE_ALL_SCENARIO: scenario,
  })
  const app = f.app
  const text = async (id: string) => (await app.getByTestId(id).textContent()) ?? ''
  const s: Stage = {
    app, text,
    click: async (id) => { await app.getByTestId(id).waitFor({ timeoutMs: 8_000 }); await app.getByTestId(id).click() },
    says: (id, part) => until(async () => { const said = await text(id); return typeof part === 'string' ? said.includes(part) : part.test(said) }, `${id} says ${part}`),
    gone: (id) => until(async () => (await app.getByTestId(id).count()) === 0, `${id} is gone`),
    shot: async (name) => { await Bun.sleep(450); await app.screenshot({ path: path.join(out, `${name}-${theme}.png`) }); console.log(`shot ${name}-${theme}`) },
    control: async (patches = {}) => (await fetch(readFileSync(path.join(scratch, 'control-url'), 'utf8'), { method: 'POST', body: JSON.stringify(patches) })).json() as Promise<string[]>,
    ended: () => { try { process.kill(f.pid, 0); return false } catch { return true } },
  }
  try {
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 25_000 })
    await steps(s)
  } catch (error) {
    await app.screenshot({ path: path.join(out, `failed-${scenario}-${theme}.png`) }).catch(() => {})
    console.error(f.diagnostics())
    throw error
  } finally { await f.close() }
}
const scratch = async (run: (dir: string) => Promise<void>) => { const dir = mkdtempSync(path.join(tmpdir(), 'gpuix-update-all-')); try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) } }

/** The card once every machine was read. */
async function openCard(s: Stage) {
  await s.click('update-announcement-dismiss')
  await s.gone('update-announcement')
  await s.click('rail-update')
  await s.says('rail-update-card', /Studio PC.*Build server/s)
}
const done = { status: 'updated', update_available: false }
const updating = (patch: object) => ({ update_id: 'x', target_version: '0.37.0', current_version: '0.36.0', latest_version: '0.37.0', checked_at: null, message: '', ...patch })

/** The whole run: the question, progress, the countdown with Later, one machine that fails, its retry, and the end. */
async function wholeRun(s: Stage) {
  await openCard(s)
  await s.shot('1-card')
  await s.click('harness-update-all')
  await s.says('update-all-dialog', '2 running')
  await s.says('update-all-note', 'Running threads finish first. 3 open terminals will close.')
  await s.shot('2-dialog')
  await s.click('update-all-skipped')
  await s.says('update-all-dialog', 'Offline')
  await s.shot('3-dialog-skipped')
  await s.click('update-all-confirm')
  await s.gone('update-all-dialog')
  await until(async () => (await s.control()).filter((name) => name.startsWith('harness_updates.run')).length === 5, 'every agent was asked')
  assert.ok(!(await s.control()).some((name) => name.startsWith('daemon_update.run')), 'no Kybern before its agents')
  await s.click('rail-update')
  await s.says('update-machine-studio-detail', 'Waiting for running work')
  await s.says('update-machine-build-detail', 'Updating Codex…')
  await s.shot('4-agents')
  await s.control({ build: { agents: { codex: { ...done, version: '0.170.0' } } } })
  await until(async () => (await s.control()).includes('daemon_update.run build'), 'Build server was asked for its Kybern')
  await s.control({ build: { update: updating({ update_id: 'build-1', status: 'updating', download_percent: 40, message: 'Downloading 0.37.0…' }) } })
  await s.says('update-machine-build', '40%')
  await s.shot('5-kybern')
  // Studio PC waits for its own threads, so this app does not wait for it.
  await s.control({ build: { update: updating({ update_id: 'build-1', status: 'failed', message: 'checksum mismatch' }) }, laptop: { agents: { 'claude-code': { ...done, version: '2.1.400' } } } })
  await s.says('rail-update-app', /Restarts in \ds/)
  await s.shot('6-countdown')
  await s.click('rail-update-later')
  // Off the button, whose tooltip would cover the card.
  await s.app.getByTestId('update-machine-studio').hover()
  await s.says('update-machine-build-detail', 'Kybern didn’t install.')
  await s.control({ studio: { threads: 0, agents: { 'claude-code': { ...done, version: '2.1.400' }, codex: { ...done, version: '0.170.0' }, opencode: { ...done, version: '1.5.0' } } } })
  await until(async () => (await s.control()).includes('daemon_update.run studio'), 'Studio PC was asked for its Kybern')
  await s.control({ studio: { online: false } })
  await s.says('update-machine-studio-detail', 'Restarting…')
  await s.control({ studio: { online: true, version: '0.37.0', update: updating({ update_id: 'studio-1', status: 'current', current_version: '0.37.0' }) } })
  await s.says('update-machine-studio-detail', 'Updated')
  await s.app.getByTestId('update-all-dismiss').waitFor({ timeoutMs: 10_000 })
  await s.shot('7-failed')
  await s.click('update-machine-build-retry')
  await until(async () => (await s.control()).filter((name) => name === 'daemon_update.run build').length === 2, 'Build server was asked again')
  await s.control({ build: { version: '0.37.0', update: updating({ update_id: 'build-2', status: 'current', current_version: '0.37.0' }) } })
  await until(async () => await s.app.getByText('Updated 2 machines').count() > 0, 'the run says it is done')
  await s.shot('8-done')
}

/** The app restarts itself last, and the one that comes back goes on with the machine that was waiting. */
async function restart(theme: string) {
  await scratch(async (dir) => {
    await stage(theme, 'behind', dir, async (s) => {
      await openCard(s)
      await s.click('harness-update-all')
      await s.click('update-all-confirm')
      await until(async () => (await s.control()).filter((name) => name.startsWith('harness_updates.run')).length === 5, 'every agent was asked')
      await s.control({ build: { version: '0.37.0', agents: { codex: { ...done, version: '0.170.0' } } }, laptop: { agents: { 'claude-code': { ...done, version: '2.1.400' } } } })
      await until(async () => s.ended(), 'the app restarts itself', 30_000)
    })
    assert.notEqual(readFileSync(path.join(dir, 'Kybern.AppImage'), 'latin1').slice(0, 3), 'the', 'the verified release replaced the running copy')
    await stage(theme, 'restarted', dir, async (s) => {
      await s.click('rail-update')
      await s.says('update-all-progress', /2 of 3/)
      await s.says('update-machine-studio-detail', /Waiting|Updating/)
    })
    console.log(`PASS restart ${theme}`)
  })
}

/** Settings slides in, and a press during that is lost: press until the page is there. */
async function settings(s: Stage, tab: string) {
  await until(async () => { await s.click(`settings-tab-${tab}`); await Bun.sleep(300); return await s.app.getByTestId(`${tab}-update-all`).count() > 0 }, `Settings › ${tab}`)
}

async function pages(s: Stage) {
  await s.click('update-announcement-dismiss')
  await s.click('rail-settings')
  await settings(s, 'machines')
  await s.says('machines-update-all', 'Update all')
  await s.shot('9-machines-behind')
  await settings(s, 'agents')
  await s.says('agents-update-all', 'Update all')
  await s.app.getByTestId('agents-update-all').hover()
  await s.says('tooltip', /Studio PC: Claude Code, Codex, OpenCode/)
  await s.shot('10-agents-behind')
}

async function current(s: Stage) {
  await s.click('rail-settings')
  await settings(s, 'machines')
  await s.says('machines-update-all', 'Check for updates')
  await s.shot('11-machines-current')
  await s.click('machines-update-all')
  await until(async () => await s.app.getByText('No updates on the machines that answered').count() > 0, 'the check says what it found')
  await s.shot('12-machines-checked')
  await settings(s, 'agents')
  await s.says('agents-update-all', 'Check for updates')
  await s.shot('13-agents-current')
  assert.equal(await s.app.getByTestId('rail-update').count(), 0, 'nothing to update: no button in the rail')
}

/** A Kybern that knows no update method is left out with its reason: no crash, and nothing spins on. */
async function old(s: Stage) {
  await openCard(s)
  await s.click('harness-update-all')
  await s.says('update-all-row-studio', /0\.37\.0/)
  assert.doesNotMatch(await s.text('update-all-row-studio'), /Codex/, 'its agents are unknown')
  await s.click('update-all-confirm')
  await s.gone('update-all-dialog')
  await s.click('rail-update')
  await s.says('update-machine-studio-detail', 'Update Kybern on that machine')
  await s.shot('14-old-kybern')
}

try {
  for (const theme of themes) {
    if (parts.includes('run')) await scratch((dir) => stage(theme, 'behind', dir, wholeRun))
    if (parts.includes('restart')) await restart(theme)
    if (parts.includes('pages')) await scratch((dir) => stage(theme, 'behind', dir, pages))
    if (parts.includes('old')) await scratch((dir) => stage(theme, 'old', dir, old))
    if (parts.includes('current')) await scratch((dir) => stage(theme, 'current', dir, current))
  }
  console.log('PASS')
} finally { release() }
process.exit(0)
