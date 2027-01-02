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
  for (const end = Date.now() + 10_000; !(await app.getByTestId('machines-add-open').count());) {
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
  'setup-question': { env: { ...SETUP, CONNECT_ELSEWHERE: '1' }, steps: signedIn('question') },
  'setup-allow': { env: { ...SETUP, CONNECT_ELSEWHERE: '1' }, steps: signedIn('allow') },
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
  'sheet-question': { env: { CONNECT_ELSEWHERE: '1' }, steps: async (tools) => { await settings(tools); await tools.click('connect-sign-in'); await tools.seen('connect-open'); await tools.change({ to: 'question' }); await tools.seen('connect-yes') } },
  'sheet-allow': { env: { CONNECT_ELSEWHERE: '1' }, steps: async (tools) => { await settings(tools); await tools.click('connect-sign-in'); await tools.seen('connect-open'); await tools.change({ to: 'allow-many' }); await Bun.sleep(300) } },
  'sheet-phone': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('phone-add'); await tools.seen('connect-qr') } },
  'card-waiting': { env: { CONNECT_STATUS: 'approval' }, steps: ({ seen }) => seen('connect-waiting') },
  'card-joining': { env: { CONNECT_STATUS: 'joining' }, steps: ({ seen }) => seen('connect-waiting') },
  'card-joining-long': { env: { CONNECT_STATUS: 'joining', CONNECT_LONG: '1' }, steps: ({ seen }) => seen('connect-waiting') },
  'card-too-late': { env: { CONNECT_STATUS: 'joining', CONNECT_DECIDE: 'gone' }, steps: async ({ seen, click }) => { await seen('connect-waiting'); await Bun.sleep(600); await click('connect-allow-m-new') } },
  'card-new-code': { env: { CONNECT_STATUS: 'joining', CONNECT_DECIDE: 'again' }, steps: async ({ seen, click }) => { await seen('connect-waiting'); await Bun.sleep(600); await click('connect-allow-m-new') } },
  'card-next': { env: { CONNECT_STATUS: 'both-waiting' }, steps: async ({ seen, click }) => { await seen('connect-allow-d-new'); await Bun.sleep(600); await click('connect-allow-d-new'); await seen('connect-allow-m-new') } },
  'card-over-add': { env: { CONNECT_STATUS: 'online' }, steps: async (tools) => { await settings(tools); await tools.click('machines-add-open'); await tools.change({ to: 'joining' }); await tools.seen('connect-waiting') } },
  'toast-joined': { env: { CONNECT_STATUS: 'joined' }, steps: () => Bun.sleep(1500) },
  'toast-joined-many': { env: { CONNECT_STATUS: 'joined-many' }, steps: () => Bun.sleep(1500) },
  'app-two-machines': { env: { CONNECT_STATUS: 'online', CONNECT_MACHINES: '3' }, steps: () => Bun.sleep(1500) },
}

// Settings → Machines: the page in the cases it has to hold for, and its sheets.
const ON = { CONNECT_STATUS: 'online' }
const TAILNET = { CONNECT_MEMBER: '1', CONNECT_WITH: 'paired,exposed' }
const then = (...ids: string[]) => async (tools: Tools) => { await settings(tools); for (const id of ids) await tools.click(id) }
const search = (text: string) => async ({ app, click, seen }: Tools) => { await click('rail-settings'); await seen('settings-search'); await app.getByTestId('settings-search').fill(text); await app.call('keystrokes', { keys: 'enter' }); await Bun.sleep(300) }
Object.assign(SHOTS, {
  'page-new': { env: {}, steps: settings },
  'page-two': { env: { ...ON, CONNECT_STATUS: 'second' }, steps: settings },
  'page-connect': { env: { ...ON, CONNECT_MACHINES: '4' }, steps: settings },
  'page-tailscale': { env: { ...TAILNET, CONNECT_MACHINES: '4' }, steps: settings },
  'page-both': { env: { ...ON, CONNECT_MACHINES: '4', CONNECT_MEMBER: '1', CONNECT_WITH: 'paired,left,exposed' }, steps: settings },
  'page-ten': { env: { ...ON, CONNECT_MACHINES: '10', CONNECT_PHONES: '6', CONNECT_LONG: '1', KYBERN_WINDOW_SIZE: '1280x1360' }, steps: settings },
  'page-updates': { env: { ...ON, CONNECT_MACHINES: '4', CONNECT_MEMBER: '1', CONNECT_WITH: 'behind,failed-update' }, steps: settings },
  'page-trouble': { env: { ...ON, CONNECT_MACHINES: '4', CONNECT_MEMBER: '1', CONNECT_TAILSCALE: 'stopped', CONNECT_WITH: 'same-name,outbox', KYBERN_WINDOW_SIZE: '1280x1100' }, steps: settings },
  'page-made-up-name': { env: { ...ON, CONNECT_MACHINES: '3', CONNECT_MEMBER: '1', CONNECT_WITH: 'made-up' }, steps: settings },
  'page-problem': { env: { CONNECT_PROBLEM: 'connect_removed' }, steps: settings },
  'page-limit': { env: { ...ON, CONNECT_PROBLEM: 'connect_person_limit' }, steps: settings },
  'page-off': { env: { CONNECT_STATUS: 'off' }, steps: settings },
  'page-waiting': { env: { CONNECT_STATUS: 'approval' }, steps: settings },
  'page-allow-me': { env: { ...ON, CONNECT_ALLOW_ME: '1' }, steps: settings },
  'page-no-connect': { env: { CONNECT_MISSING: '1' }, steps: settings },
  'page-small': { env: { ...ON, ...SMALL, CONNECT_LONG: '1', CONNECT_WITH: 'behind' }, steps: settings },
  'page-reduced': { env: { ...ON, KYBERN_REDUCED_MOTION: '1' }, steps: settings },
  'computer-this': { env: { ...ON, CONNECT_MEMBER: '1' }, steps: then('machine-fixture-laptop') },
  'computer-other': { env: { ...ON, CONNECT_MEMBER: '1', CONNECT_WITH: 'behind' }, steps: then('machine-fixture-0') },
  'computer-connect': { env: ON, steps: then('machine-fixture-0') },
  'computer-away': { env: { ...ON, CONNECT_MACHINES: '4', CONNECT_MEMBER: '1', CONNECT_WITH: 'outbox' }, steps: then('machine-fixture-2') },
  'computer-remove': { env: { ...ON, CONNECT_MACHINES: '4', CONNECT_MEMBER: '1' }, steps: then('machine-fixture-0', 'computer-remove') },
  'computer-long': { env: { ...ON, ...SMALL, CONNECT_LONG: '1' }, steps: then('machine-fixture-0') },
  phone: { env: ON, steps: then('phone-d-pixel') },
  'phone-remove': { env: ON, steps: then('phone-d-pixel', 'phone-remove') },
  account: { env: ON, steps: then('connect-account') },
  'account-off': { env: { CONNECT_STATUS: 'off' }, steps: then('connect-account') },
  'account-sign-out': { env: ON, steps: then('connect-account', 'connect-sign-out') },
  'account-delete': { env: ON, steps: then('connect-account', 'connect-delete') },
  'network-new': { env: {}, steps: then('machines-network') },
  'network-missing': { env: { CONNECT_TAILSCALE: 'missing' }, steps: then('machines-network') },
  'network-on': { env: { ...ON, CONNECT_MACHINES: '4', CONNECT_MEMBER: '1', CONNECT_WITH: 'left,exposed' }, steps: then('machines-network', 'machines-doctor') },
  'add-computer': { env: ON, steps: then('machines-add-open') },
  'add-computer-more': { env: { ...ON, CONNECT_MEMBER: '1' }, steps: then('machines-add-open', 'machines-other-ways') },
  'add-computer-signed-out': { env: {}, steps: then('machines-add-open') },
  'add-computer-tailscale': { env: { ...TAILNET, CONNECT_WITH: 'found' }, steps: then('machines-add-open') },
  'add-computer-code': { env: { ...ON, CONNECT_MEMBER: '1' }, steps: then('machines-add-open', 'machines-other-ways', 'machines-with-code') },
  'add-computer-no-connect': { env: { CONNECT_MISSING: '1' }, steps: then('machines-add-open') },
  'add-phone': { env: ON, steps: async (tools) => { await then('phone-add')(tools); await tools.seen('connect-qr') } },
  'add-phone-signed-out': { env: {}, steps: then('phone-add') },
  'add-phone-code': { env: { ...ON, CONNECT_WITH: 'exposed' }, steps: then('phone-add', 'connect-use-code') },
  'add-phone-code-unreachable': { env: ON, steps: then('phone-add', 'connect-use-code') },
  'add-phone-tailscale': { env: { ...TAILNET }, steps: then('phone-add') },
  'search-clipboard': { env: { ...ON, CONNECT_MEMBER: '1' }, steps: search('clipboard') },
  'search-approval': { env: ON, steps: search('approval') },
  'search-same-version': { env: { ...ON, CONNECT_MEMBER: '1' }, steps: search('same version') },
  'search-qr': { env: ON, steps: search('qr') },
} satisfies Record<string, Shot>)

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
