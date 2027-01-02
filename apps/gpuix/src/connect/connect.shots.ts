// Pictures of Kybern Connect in every state, in the real app on the fixture daemon: `bun src/connect/connect.shots.ts [name…]`
// (`SHOT_THEMES=dark,light`, `SHOT_OUT=dir`, `SHOT_JOBS=6` windows at a time). Every window has a scratch folder of its own.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.SHOT_OUT ?? 'native/build/connect')
const themes = (process.env.SHOT_THEMES ?? 'light,dark').split(',').filter(Boolean)
mkdirSync(out, { recursive: true })

type App = Awaited<ReturnType<typeof launchFixture>>['app']
interface Tools { app: App; click: (id: string) => Promise<void>; seen: (id: string) => Promise<void>; change: (patch: Partial<ConnectStatus> | { to: string }) => Promise<void> }
interface Shot { env: Record<string, string>; steps?: (tools: Tools) => Promise<void> }

const SETUP = { KYBERN_ONBOARDING: '1', KYBERN_ONBOARDING_SCENE: 'connect' }
const settings = async ({ app, click }: Tools) => {
  await click('rail-settings')
  // The page slides in, so the first press on a tab may fall beside it.
  for (const end = Date.now() + 10_000; !(await app.getByTestId('paired-devices-open').count());) {
    if (Date.now() > end) throw new Error('Settings → Machines did not open')
    await click('settings-tab-machines')
    await Bun.sleep(300)
  }
}
const press = (id: string) => async ({ click }: Tools) => click(id)
/** Signs in on the scene that is up, as the browser would, and leaves the account at `to`. */
const signedIn = (to: string) => async ({ click, seen, change }: Tools) => { await click('connect-github'); await seen('connect-open'); await change({ to }) }
const SMALL = { KYBERN_WINDOW_SIZE: '760x560' }

const SHOTS: Record<string, Shot> = {
  'setup-offer': { env: SETUP },
  'setup-busy': { env: { ...SETUP, CONNECT_SIGN_IN: 'hang' }, steps: press('connect-github') },
  'setup-browser': { env: SETUP, steps: press('connect-github') },
  'setup-scan': { env: SETUP, steps: signedIn('first') },
  'setup-scan-loading': { env: { ...SETUP, CONNECT_INVITE: 'hang' }, steps: signedIn('first') },
  'setup-connected': { env: SETUP, steps: async (tools) => { await signedIn('first')(tools); await tools.seen('connect-qr'); await tools.change({ to: 'connected' }) } },
  'setup-second': { env: SETUP, steps: signedIn('second') },
  'setup-expired': { env: { ...SETUP, CONNECT_SIGN_IN: 'sign_in_expired' }, steps: press('connect-github') },
  'setup-too-many': { env: { ...SETUP, CONNECT_SIGN_IN: 'connect_too_many_machines' }, steps: press('connect-github') },
  'setup-offline': { env: { ...SETUP, CONNECT_SIGN_IN: 'connect_offline' }, steps: press('connect-github') },
  'setup-limit': { env: { ...SETUP, CONNECT_SIGN_IN: 'connect_service_limit' }, steps: press('connect-github') },
  'setup-small': { env: { ...SETUP, ...SMALL }, steps: signedIn('first') },
  'setup-reduced': { env: { ...SETUP, KYBERN_REDUCED_MOTION: '1' } },
  notice: { env: { CONNECT_NOTICE: '1' }, steps: ({ seen }) => seen('connect-sheet') },
  'notice-small': { env: { ...SMALL, CONNECT_NOTICE: '1' }, steps: ({ seen }) => seen('connect-sheet') },
  'sheet-browser': { env: {}, steps: async (tools) => { await settings(tools); await tools.click('connect-sign-in'); await tools.seen('connect-open') } },
  'sheet-phone': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('connect-add-phone'); await tools.seen('connect-qr') } },
  'settings-signed-out': { env: {}, steps: settings },
  'settings-signed-out-problem': { env: { CONNECT_PROBLEM: 'connect_removed' }, steps: settings },
  'settings-on': { env: { CONNECT_STATUS: 'online' }, steps: settings },
  'settings-first': { env: { CONNECT_STATUS: 'first' }, steps: settings },
  'settings-network': { env: { CONNECT_STATUS: 'online', CONNECT_MEMBER: '1' }, steps: settings },
  'settings-ten': { env: { CONNECT_STATUS: 'online', CONNECT_MACHINES: '10', KYBERN_WINDOW_SIZE: '1280x1200' }, steps: settings },
  'settings-long': { env: { CONNECT_STATUS: 'online', CONNECT_LONG: '1', KYBERN_WINDOW_SIZE: '900x820' }, steps: settings },
  'settings-off': { env: { CONNECT_STATUS: 'off' }, steps: settings },
  'settings-approval': { env: { CONNECT_STATUS: 'approval' }, steps: settings },
  'settings-allow-me': { env: { CONNECT_STATUS: 'online', CONNECT_ALLOW_ME: '1' }, steps: settings },
  'settings-limit': { env: { CONNECT_STATUS: 'online', CONNECT_PROBLEM: 'connect_person_limit' }, steps: settings },
  'settings-missing': { env: { CONNECT_MISSING: '1' }, steps: settings },
  'settings-menu': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('connect-more'); await tools.seen('connect-delete') } },
  'settings-sign-out': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('connect-more'); await tools.click('connect-sign-out'); await tools.seen('connect-leave-dialog') } },
  'settings-delete': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('connect-more'); await tools.click('connect-delete'); await tools.seen('connect-leave-dialog') } },
  'settings-remove': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('connect-remove-d-pixel'); await tools.seen('connect-remove-dialog') } },
  'card-waiting': { env: { CONNECT_STATUS: 'approval' }, steps: ({ seen }) => seen('connect-waiting') },
  'toast-joined': { env: { CONNECT_STATUS: 'joined' }, steps: () => Bun.sleep(1500) },
  'toast-joined-many': { env: { CONNECT_STATUS: 'joined-many' }, steps: () => Bun.sleep(1500) },
  'app-two-machines': { env: { CONNECT_STATUS: 'online', CONNECT_MACHINES: '3' }, steps: () => Bun.sleep(1500) },
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SHOTS)
const jobs = names.flatMap((name) => themes.map((theme) => ({ name, theme })))
let failed = 0

async function take({ name, theme }: (typeof jobs)[number]) {
  const shot = SHOTS[name]
  if (!shot) throw new Error(`No picture is called ${name}`)
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-connect-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'connect.fixture.ts'), {
    GPUIX_BACKGROUND: '1', KYBERN_NO_ACTIVATE: '1', KYBERN_APPEARANCE: theme, KYBERN_DATA_DIR: scratch, KYBERN_CLIENT_CONFIG_DIR: path.join(scratch, 'client'),
    KYBERN_GPUIX_CREDENTIALS_DIR: scratch, KYBERN_SSH_CONFIG: '/dev/null', KYBERN_OPEN_URL_LOG: path.join(scratch, 'urls'),
    KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_OPAQUE: '1', KYBERN_WINDOW_SIZE: '1280x820', ...shot.env,
  })
  const { app } = fixture
  const seen = async (id: string) => { await app.getByTestId(id).waitFor({ timeoutMs: 12_000 }) }
  const click = async (id: string) => {
    await seen(id)
    // A control that is still arriving refuses the press.
    for (const end = Date.now() + 10_000; ;) { try { await app.getByTestId(id).click(); return } catch (error) { if (Date.now() > end) throw error; await Bun.sleep(50) } }
  }
  const change: Tools['change'] = async (patch) => { await fetch(`http://127.0.0.1:${readFileSync(path.join(scratch, 'daemon.port'), 'utf8')}/control`, { method: 'POST', body: JSON.stringify(patch) }) }
  try {
    await seen(shot.env.KYBERN_ONBOARDING ? 'onboarding-connect-step' : 'app-ready')
    await shot.steps?.({ app, click, seen, change })
    await Bun.sleep(1100)
    await app.screenshot({ path: path.join(out, `${name}-${theme}.png`) })
    console.log('shot', name, theme)
  } catch (error) {
    failed++
    console.error('FAILED', name, theme, error instanceof Error ? error.message.slice(0, 300) : error, fixture.diagnostics().slice(-600))
    await app.screenshot({ path: path.join(out, `failed-${name}-${theme}.png`) }).catch(() => {})
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}

await Promise.all(Array.from({ length: Number(process.env.SHOT_JOBS ?? 6) }, async () => { for (let job = jobs.shift(); job; job = jobs.shift()) await take(job) }))
process.exit(failed ? 1 : 0)
