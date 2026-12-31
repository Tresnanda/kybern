// Remote screens on the made-up daemon of `sandboxes.fixture.tsx`: still pictures instead of video, and the screens' states from the
// environment. Run by `remote.shots.ts`.
//
// `REMOTE_DESKTOP`: `watching`, `mine`, `free` (nobody uses it), `sound`, `asleep`, `reconnecting` or `lost`, for the sandbox of the
// thread `shared-1`, or of `asleep-pay`. `REMOTE_DOCK` is the width of the right sidebar. `REMOTE_PHONES`: `mac` (iPhones on a Mac and Android in a sandbox), `android` (the one that is on is Android), `off`
// or `none`. `REMOTE_PHONE`: the phase of the phone that opens.
import { FakeDesktop } from './FakeDesktop.tsx'
import { homeScreen, shopApp } from './FakePhone.tsx'
import type { Phone, RemoteScreen } from './model.ts'
import { getRemote, setRemote, type RemoteState } from './store.ts'

const CLAUDE = { provider: 'claude-code', name: 'Claude Code' }
/** The tab's size at 1440 x 900, which a desktop takes while no agent uses it. */
const TAB = { width: 1122, height: 844 }
const DETAIL = 'WebSocket closed: 1006 (no close frame)\nlast frame 41 s ago, 5 attempts'
const desktop = (patch: Partial<RemoteScreen>): RemoteScreen => ({ phase: 'live', size: TAB, mine: false, price: '$0.084 an hour', detail: DETAIL, ...patch })
const DESKTOPS: Record<string, RemoteScreen> = {
  watching: desktop({ agent: CLAUDE, pointer: { x: 432, y: 330 } }),
  mine: desktop({ agent: CLAUDE, mine: true, pointer: { x: 262, y: 452 } }),
  free: desktop({}),
  sound: desktop({ sound: 'on' }),
  asleep: desktop({ phase: 'off', price: '$0.042 an hour' }),
  reconnecting: desktop({ phase: 'reconnecting', agent: CLAUDE }),
  lost: desktop({ phase: 'lost', agent: CLAUDE }),
}

const MAC = { id: 'mac', name: 'MacBook Pro', mac: true }, STUDIO = { id: 'studio-mac', name: 'Mac Studio', mac: true }
const IPHONE = { width: 402, height: 874 }, PIXEL = { width: 412, height: 892 }
const kind = process.env.REMOTE_PHONES ?? 'mac'
const iphone = (id: string, name: string, place: Phone['place'], on = false, version = 'iOS 27.1'): Phone => ({ id, name, system: 'ios', version, place, on, size: IPHONE })
const android = (id: string, place: Phone['place'], on = false): Phone => ({ id, name: 'Android 14', system: 'android', version: 'Android 14', place, on, size: PIXEL })
const PHONES: Phone[] = kind === 'none' ? [] : [
  iphone('iphone-17-pro', 'iPhone 17 Pro', MAC, kind === 'mac'), iphone('iphone-17', 'iPhone 17', MAC), iphone('iphone-17-old', 'iPhone 17', MAC, false, 'iOS 26.4'),
  iphone('iphone-duo', 'iPhone Duo', STUDIO),
  android('android-1', { id: 'i9', name: 'acme-android-1', sandbox: true }, kind === 'android'), android('android-2', { id: 'i8', name: 'acme-android-2', sandbox: true, asleep: true }),
]
const first = PHONES.find((phone) => phone.on)
const phase = (process.env.REMOTE_PHONE ?? 'live') as RemoteScreen['phase']
const phoneScreen = (phone: Phone, patch: Partial<RemoteScreen> = {}): RemoteScreen => ({ phase: 'live', size: phone.size, mine: false, detail: DETAIL, ...patch })

setRemote({
  desktops: { [process.env.SANDBOX_THREAD === 'asleep-pay' ? 'i3' : 'i2']: DESKTOPS[process.env.REMOTE_DESKTOP ?? 'free']! },
  phones: PHONES,
  phoneScreens: first ? { [first.id]: phoneScreen(first, { phase, ...(process.env.REMOTE_AGENT ? { agent: CLAUDE, pointer: { x: 344, y: 450 }, mine: process.env.REMOTE_AGENT === 'waits' } : {}) }) } : {},
  pictures: { i2: FakeDesktop, 'iphone-17-pro': process.env.REMOTE_AGENT ? shopApp('pill') : homeScreen('pill'), 'iphone-17': homeScreen('pill'), 'android-1': process.env.REMOTE_AGENT ? shopApp('dot') : homeScreen('dot') } satisfies RemoteState['pictures'],
}, {
  // Nothing answers: each stays in the state it was asked for, to be looked at.
  wake: (id) => patchDesktop(id, { phase: 'starting' }),
  reconnect: (id) => patchDesktop(id, { phase: 'reconnecting' }),
  resize: (id, size) => patchDesktop(id, { size }),
  start: (id) => { const phone = PHONES.find((one) => one.id === id)!; setRemote({ phoneScreens: { ...getRemote().phoneScreens, [id]: phoneScreen(phone, { phase: 'starting' }) } }) },
  stop: (id) => { const { [id]: _gone, ...rest } = getRemote().phoneScreens; setRemote({ phoneScreens: rest, phones: getRemote().phones.map((phone) => (phone.id === id ? { ...phone, on: false } : phone)) }) },
})
function patchDesktop(id: string, patch: Partial<RemoteScreen>) {
  const { desktops } = getRemote()
  if (desktops[id]) setRemote({ desktops: { ...desktops, [id]: { ...desktops[id]!, ...patch } } })
}

await import('../sandboxes/sandboxes.fixture.tsx')
if (process.env.REMOTE_DOCK) (await import('../dock/store.ts')).setDock(process.env.SANDBOX_THREAD!, { width: Number(process.env.REMOTE_DOCK) })
