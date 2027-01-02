// Remote screens on the made-up daemon of `sandboxes.fixture.tsx`: still pictures instead of video, and the screens' states from the
// environment. Run by `remote.shots.ts`.
//
// `REMOTE_DESKTOP`: `watching`, `mine`, `other` and `other-rests` (the agent of another thread has it), `free` (nobody uses it), `sound`, `asleep`, `reconnecting` or `lost`, for the sandbox of the
// thread `shared-1`, or of `asleep-pay`. `REMOTE_DOCK` is the width of the right sidebar. `REMOTE_PHONES`: `mac` (several machines, two
// phones on), `android` (the one that is on is Android), `off`, `one` (a single Mac), `cloud` (an iPhone sandbox that is off), or a machine without phones: see `HOSTS`.
// `REMOTE_MORE`: the sandbox of `asleep-pay` has a desktop too, asleep.
// `REMOTE_PHONE`: the phase of the phone that opens. `REMOTE_AGENT`: `works`, `waits` or `none`, with an app in front.
import { FakeDesktop } from './FakeDesktop.tsx'
import { homeScreen, shopApp } from './FakePhone.tsx'
import type { Phone, PhoneHost, RemoteScreen } from './model.ts'
import { cloudPhone } from './remote.iphone.fixture.ts'
import { getRemote, setRemote, type RemoteState } from './store.ts'

const CLAUDE = { provider: 'claude-code', name: 'Claude Code' }
/** The agent of `shared-2`, in the same sandbox. */
const OTHER = { provider: 'codex', name: 'Codex', thread: 'shared-2' }
const SAVE = { id: 'c1', name: 'kybern_computer_act', input: { window: 'w7', steps: [{ set: '@4', value: 'Acme' }, { press: '@9' }] } }
/** The tab's size at 1440 x 900, which a desktop takes while no agent uses it. */
const TAB = { width: 1122, height: 844 }
const DETAIL = 'WebSocket closed: 1006 (no close frame)\nlast frame 41 s ago, 5 attempts'
const desktop = (patch: Partial<RemoteScreen>): RemoteScreen => ({ phase: 'live', size: TAB, mine: false, price: '$0.084 an hour', detail: DETAIL, ...patch })
const DESKTOPS: Record<string, RemoteScreen> = {
  watching: desktop({ agent: CLAUDE, pointer: { x: 432, y: 330 } }),
  mine: desktop({ agent: CLAUDE, mine: true, pointer: { x: 262, y: 452 } }),
  other: desktop({ agent: { ...OTHER, call: SAVE }, pointer: { x: 262, y: 452 } }),
  'other-rests': desktop({ agent: OTHER, pointer: { x: 262, y: 452 } }),
  free: desktop({}),
  sound: desktop({ sound: 'on' }),
  asleep: desktop({ phase: 'off', price: '$0.042 an hour' }),
  reconnecting: desktop({ phase: 'reconnecting', agent: CLAUDE }),
  lost: desktop({ phase: 'lost', agent: CLAUDE }),
}

const MAC = { id: 'mac', name: 'MacBook Pro', mac: true }, STUDIO = { id: 'studio-mac', name: 'Mac Studio', mac: true }
const IPHONE = { width: 402, height: 874 }, PIXEL = { width: 412, height: 892 }
const kind = process.env.REMOTE_PHONES ?? 'mac'
const iphone = (id: string, name: string, place: Phone['place'], more: Partial<Phone> = {}): Phone => ({ id, name, system: 'ios', version: 'iOS 27.1', place, on: false, size: IPHONE, ...more })
const android = (id: string, name: string, place: Phone['place'], more: Partial<Phone> = {}): Phone => ({ id, name, system: 'android', version: 'Android 14', place, on: false, size: PIXEL, ...more })
const MACS = [
  iphone('iphone-17-pro', 'iPhone 17 Pro', MAC, { on: kind === 'mac' || kind === 'one' }), iphone('iphone-17', 'iPhone 17', MAC), iphone('iphone-17-old', 'iPhone 17', MAC, { version: 'iOS 26.4' }),
  iphone('iphone-air', 'iPhone Air', MAC, { fresh: true }),
]
const PHONES: Phone[] = kind === 'one' ? MACS : kind === 'cloud' ? [...['iPhone 17 Pro', 'iPhone 17 Pro Max', 'iPhone Air', 'iPhone 17', 'iPhone 17e', 'iPad Pro 13-inch'].map((name, n) => cloudPhone(`cloud-${n}`, name, 'iphone-1')), android('android-2', 'Android 14', { id: 'i8', name: 'acme-android-2', sandbox: true, asleep: true })] : ['mac', 'android', 'off'].includes(kind) ? [
  ...MACS, android('pixel', 'Pixel 9', MAC, { on: kind === 'mac', real: true }),
  iphone('iphone-duo', 'iPhone Duo', STUDIO),
  android('android-1', 'Android 14', { id: 'i9', name: 'acme-android-1', sandbox: true }, { on: kind === 'android' }), android('android-2', 'Android 14', { id: 'i8', name: 'acme-android-2', sandbox: true, asleep: true }),
] : []
const mac = (more: Partial<PhoneHost>): PhoneHost => ({ ...MAC, state: 'ready', ...more })
/** What each scene's machines answer. In the full list one is slow and one is away. */
const HOSTS: Record<string, PhoneHost[]> = {
  one: [mac({ needs: ['android'] })], none: [], cloud: [], xcode: [mac({ needs: ['xcode', 'android'] })], ios: [mac({ needs: ['ios'] })], 'ios-installing': [mac({ needs: ['ios'], progress: '3.1 of 8.4 GB' })],
  installing: [mac({ state: 'installing' })], failed: [mac({ state: 'failed', problem: { message: 'getaddrinfo ENOTFOUND registry.npmjs.org', data: { problem: { kind: 'offline', subject: 'phone_helpers', title: 'Phones couldn’t be set up', hint: 'Check the internet connection, then try again.', detail: 'getaddrinfo ENOTFOUND registry.npmjs.org' } } } })], looking: [mac({ state: 'looking' })], offline: [mac({ state: 'offline' })],
}
const hosts = HOSTS[kind] ?? [mac({ needs: ['android'] }), { ...STUDIO, state: 'ready' }, { id: 'office', name: 'Office iMac', mac: true, state: 'looking' }, { id: 'mini', name: 'Mac mini', mac: true, state: 'offline' }]
const first = PHONES.find((phone) => phone.on)
const phase = (process.env.REMOTE_PHONE ?? 'live') as RemoteScreen['phase']
const phoneScreen = (phone: Phone, patch: Partial<RemoteScreen> = {}): RemoteScreen => ({ phase: 'live', size: phone.size, mine: false, detail: DETAIL, ...patch })

setRemote({
  desktops: { [process.env.SANDBOX_THREAD === 'asleep-pay' ? 'i3' : 'i2']: DESKTOPS[process.env.REMOTE_DESKTOP ?? 'free']!, ...(process.env.REMOTE_MORE ? { i3: DESKTOPS.asleep! } : {}) },
  phones: PHONES, hosts,
  phoneSettings: Object.fromEntries(PHONES.map((phone) => [phone.id, process.env.REMOTE_AGENT ? { app: { name: 'Acme', may: ['Photos', 'Notifications'] as const } } : {}])),
  phoneScreens: first ? { ...(kind === 'mac' ? { pixel: phoneScreen(PHONES.find((one) => one.id === 'pixel')!) } : {}), [first.id]: phoneScreen(first, { phase, ...(['works', 'waits'].includes(process.env.REMOTE_AGENT ?? '') ? { agent: CLAUDE, pointer: { x: 344, y: 450 }, mine: process.env.REMOTE_AGENT === 'waits' } : {}) }) } : {},
  pictures: { i2: FakeDesktop, 'iphone-17-pro': process.env.REMOTE_AGENT ? shopApp('pill') : homeScreen('pill'), 'iphone-17': homeScreen('pill'), pixel: shopApp('dot'), 'android-1': process.env.REMOTE_AGENT ? shopApp('dot') : homeScreen('dot') } satisfies RemoteState['pictures'],
}, {
  // Nothing answers: each stays in the state it was asked for, to be looked at.
  wake: (id) => patchDesktop(id, { phase: 'starting' }),
  reconnect: (id) => patchDesktop(id, { phase: 'reconnecting' }),
  resize: (id, size) => patchDesktop(id, { size }),
  press: () => {},
  set: (id, patch) => setRemote({ phoneSettings: { ...getRemote().phoneSettings, [id]: { ...getRemote().phoneSettings[id], ...patch } } }),
  fix: () => {},
  start: (id) => { const phone = PHONES.find((one) => one.id === id)!; setRemote({ phoneScreens: { ...getRemote().phoneScreens, [id]: phoneScreen(phone, { phase: 'starting' }) } }) },
  stop: (id) => { const { [id]: _gone, ...rest } = getRemote().phoneScreens; setRemote({ phoneScreens: rest, phones: getRemote().phones.map((phone) => (phone.id === id ? { ...phone, on: false } : phone)) }) },
})
function patchDesktop(id: string, patch: Partial<RemoteScreen>) {
  const { desktops } = getRemote()
  if (desktops[id]) setRemote({ desktops: { ...desktops, [id]: { ...desktops[id]!, ...patch } } })
}

await import('../sandboxes/sandboxes.fixture.tsx')
if (process.env.REMOTE_DOCK) (await import('../dock/store.ts')).setDock(process.env.SANDBOX_THREAD!, { width: Number(process.env.REMOTE_DOCK) })
