// The phones of every machine in reach: which there are, and the live picture of the one that is shown. Each machine is asked by
// itself, and only while somebody looks, so one that is slow or away never holds back the others' phones. A phone that was looked at
// stays connected for a while, as a desktop does (`desktops.ts`).
import { useEffect } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { asError, problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { sandboxPrice } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { PHONES_FEATURE, type PhoneOpenedNotification, type PhonesListResult, type Problem } from '../../../../packages/kybern-client/src/types.ts'
import { attachToComposer } from '../composer/store.ts'
import { isMachineAway, machineLive } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { openQuietly } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { latestSettings, refreshSettings } from '../settings/store.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { REMOTE_SCREENS } from './flag.ts'
import { controlAction, type Phone, type PhoneHost, type PhoneSettings, type RemoteScreen } from './model.ts'
import { getRemote, handBack, setPhones, setRemote, showAdded, takeControl, type Picture } from './store.ts'
import { dresser } from './stream/mark.ts'
import { openStream, type Stream } from './stream/stream.ts'
import { StreamSurface } from './stream/Surface.tsx'

/** A phone is turned on and off elsewhere too. */
const AGAIN_MS = 2000
/** While one starts, its picture should follow at once. */
const SOON_MS = 700
/** Nobody has looked at it for this long. A person's control ends by itself after as long, so nothing is taken from them. */
const LEFT_MS = 60_000
/** A start is on its way for this long before the machine has to say so. */
const STARTS_MS = 10_000

// ---- the machines ----

interface Machine { id: string; said?: PhonesListResult; error?: Error; asking: boolean; again?: () => void }
const machines = new Map<string, Machine>()
/** Phones that were just asked to start. */
const starting = new Map<string, number>()
let watchers = 0, stopListening: (() => void) | undefined

/** What this computer is called in an id while the app doesn't know it yet. */
const HERE = 'here'
const localId = () => machineHub().localMachineId ?? HERE
export const isHere = (id: string) => id === localId()
const clientOf = (id: string): KybernClient => (isHere(id) ? getClient() : null) ?? machineHub().clientFor(id)
const reaches = (id: string) => (isHere(id) ? getClient()?.status === 'open' : machineLive(id))
/** `<machine>/<its own id>`: two machines can have the same simulator. */
function parts(phone: string) {
  const at = phone.indexOf('/')
  return { machine: phone.slice(0, at), own: phone.slice(at + 1) }
}

async function ask(machine: Machine) {
  if (machine.asking) return
  machine.asking = true
  while (watchers && machines.get(machine.id) === machine && reaches(machine.id)) {
    try {
      const client = clientOf(machine.id)
      if (!client.info?.features?.includes(PHONES_FEATURE)) break
      machine.said = await client.call('phones.list', { open: true })
      machine.error = undefined
      answerFor(machine, client)
      // It was given on a card in a chat, or on another machine, so the panel has nothing to ask any more.
      if (isHere(machine.id) && machine.said.agents !== undefined && latestSettings()?.phones?.agents === undefined) void refreshSettings()
    } catch (error) {
      if (isMachineAway(error) || !reaches(machine.id)) break
      machine.error = asError(error)
    }
    publish()
    const busy = machine.said?.state !== 'ready' || machine.said.phones.some((phone) => phone.state === 'starting') || starting.size > 0
    await new Promise<void>((done) => { const timer = setTimeout(done, busy ? SOON_MS : AGAIN_MS); machine.again = () => { clearTimeout(timer); done() } })
  }
  machine.asking = false
  publish()
}
const askAgain = (id: string) => machines.get(id)?.again?.()

/** The person answered once whether agents may use phones. A machine that joined later gets the same answer. */
const answered = new Set<string>()
function answerFor({ id, said }: Machine, client: KybernClient) {
  const agents = latestSettings()?.phones?.agents
  if (agents === undefined || said?.agents !== undefined || isHere(id) || answered.has(id)) return
  answered.add(id)
  void client.call('settings.get', {})
    .then((base) => (base.phones?.agents === undefined ? client.call('settings.update', { base, settings: { ...base, phones: { ...base.phones, agents } } }) : null))
    .catch(() => answered.delete(id))
}

/** Every machine that could have phones, and those that are away as far as they had some. */
function meet() {
  const hub = machineHub(), known = new Set([localId(), ...hub.connections().map(({ record }) => record.machineId)])
  for (const id of machines.keys()) if (!known.has(id)) machines.delete(id)
  for (const id of known) {
    const machine = machines.get(id) ?? { id, asking: false }
    machines.set(id, machine)
    if (reaches(id)) void ask(machine)
  }
  publish()
}

/** What the app calls a phone of the machine behind `client`, or of the one it names. */
export function phoneIdOf({ machine_id, phone }: PhoneOpenedNotification, from: string | undefined): string { return `${machine_id ?? from ?? localId()}/${phone}` }

/** A sandbox was made for its phone, by the daemon of `home`: the panel `key` shows it as soon as that lists it. */
export function showPhoneOf(key: string, boxId: string, home: string | undefined) {
  const machine = home ?? localId()
  showAdded(key, `${machine}/box:${boxId}`)
  askAgain(machine)
}

/** Keeps the phones of every machine known for as long as something shows them. */
export function usePhones(on = true) {
  useEffect(() => {
    if (REMOTE_SCREENS || !on) return
    if (!watchers++) stopListening = machineHub().onMachinesChanged(meet)
    meet()
    return () => { if (!--watchers) { stopListening?.(); for (const machine of machines.values()) machine.again?.() } }
  }, [on])
}

const osOf = (id: string) => (isHere(id) ? { darwin: 'macos', win32: 'windows' }[process.platform as string] : undefined) ?? machineHub().set.connection(id)?.record.os ?? ''
const isMac = (id: string) => /^(mac|darwin)/i.test(osOf(id))

function hostOf(machine: Machine): PhoneHost | null {
  const { id, said, error } = machine, mac = isMac(id)
  const host = { id, name: machineHub().set.displayName(id) || 'This computer', ...(mac ? { mac } : {}) }
  // One that can't have phones isn't missed while it is away.
  if (!reaches(id)) return mac || said?.phones.length ? { ...host, state: 'offline' } : null
  if (!clientOf(id).info?.features?.includes(PHONES_FEATURE)) return mac ? { ...host, state: 'old' } : null
  if (!said) return { ...host, state: error ? 'failed' : 'looking', ...(error ? { problem: error } : {}) }
  return { ...host, state: said.state, needs: said.needs ?? [], ...(said.progress !== undefined ? { progress: said.progress } : {}), ...(said.problem ? { problem: thrown(said.problem) } : {}) }
}
/** A problem as an error that carries it, which is what the words are made from. */
const thrown = (problem: Problem) => ({ message: problem.detail ?? problem.title ?? '', data: { problem } })

const priceOf = ({ price_micros_per_hour, currency }: NonNullable<PhonesListResult['phones'][number]['sandbox']>) => {
  const price = sandboxPrice({ ...(price_micros_per_hour === undefined ? {} : { price_micros_per_hour }), ...(currency ? { currency } : {}) })
  return price ? { price } : {}
}

function phonesOf(machine: Machine, host: PhoneHost): Phone[] {
  return (machine.said?.phones ?? []).map(({ width, height, sandbox, state, problem, ...phone }) => ({
    ...phone, id: `${machine.id}/${phone.id}`, on: state === 'on', ...(state === 'starting' ? { starts: true } : {}), size: { width, height },
    place: sandbox ? { id: sandbox.box_id, name: sandbox.name, sandbox: true, ...(sandbox.asleep ? { asleep: true } : {}), ...priceOf(sandbox) } : { id: machine.id, name: host.name, ...(host.mac ? { mac: true } : {}) },
    ...(problem ? { problem: thrown(problem) } : {}),
  }))
}

function publish() {
  const hosts: PhoneHost[] = [], phones: Phone[] = []
  for (const machine of machines.values()) {
    const host = hostOf(machine)
    if (!host) continue
    hosts.push(host)
    // Of a machine that went away only the phone that somebody looks at stays, with its last picture.
    const own = phonesOf(machine, host)
    phones.push(...(host.state === 'offline' ? own.filter((phone) => open.has(phone.id)) : own))
  }
  const here = localId()
  hosts.sort((a, b) => Number(b.id === here) - Number(a.id === here))
  const states = new Map<string, string>([...machines.values()].flatMap((machine) => (machine.said?.phones ?? []).map((phone) => [`${machine.id}/${phone.id}`, phone.state] as const)))
  const phoneScreens: Record<string, RemoteScreen> = {}
  for (const phone of phones) {
    const asked = starting.get(phone.id)
    if (asked && (phone.on || phone.problem || Date.now() - asked > STARTS_MS)) starting.delete(phone.id)
    const screen = screenOf(phone, states.get(phone.id) === 'starting' || starting.has(phone.id))
    if (screen) phoneScreens[phone.id] = screen
  }
  for (const shown of open.values()) keep(shown, phones.find((phone) => phone.id === shown.id))
  const now = getRemote(), next = { phones, hosts, phoneScreens }
  // Nothing is drawn anew only because a machine was asked again.
  if (!Bun.deepEquals({ phones: now.phones, hosts: now.hosts, phoneScreens: now.phoneScreens }, next)) setRemote(next)
}

function screenOf(phone: Phone, starts: boolean): RemoteScreen | undefined {
  const size = phone.size, rest = { size, mine: false }
  if (starts) return { ...rest, phase: 'starting' }
  if (phone.problem) return { ...rest, phase: 'failed', error: phone.problem }
  if (!phone.on) return undefined
  const view = open.get(phone.id)?.stream?.view
  if (!view) return { ...rest, phase: 'connecting' }
  const detail = view.error === undefined ? undefined : describeProblem(view.error, { action: 'show the phone' }).detail
  const phase = view.phase === 'failed' && problemOf(view.error)?.subject === NO_PICTURE ? 'blank' : view.phase
  return { phase, size: view.size, mine: view.mine, first: view.first, ...(view.agent ? { agent: view.agent } : {}), ...(view.still ? { still: view.still } : {}), ...(view.error !== undefined ? { error: view.error } : {}), ...(detail ? { detail } : {}) }
}
/** The phone is on and answers, and sends nothing to draw. */
const NO_PICTURE = 'phone_no_picture'

// ---- the one that is shown ----

interface Shown { id: string; name: string; stream: Stream | null; views: number; watch: boolean; left?: ReturnType<typeof setTimeout> }
const open = new Map<string, Shown>()
const { dress, forget: undress, theme } = dresser((id) => open.get(id)?.stream)

/** Connects it once it is on, and ends that when it isn't. */
function keep(shown: Shown, phone: Phone | undefined) {
  const on = !!phone?.on && !phone.problem && !starting.has(phone.id)
  if (on && !shown.stream) begin(shown, phone)
  else if (!on && shown.stream) end(shown)
}
function begin(shown: Shown, phone: Phone) {
  const { id } = shown, { machine, own } = parts(id)
  const source = {
    async open() {
      const client = clientOf(machine)
      const { ticket, path } = await client.call('phones.screen.open', { phone: own })
      // Without the right to use it, it is there to look at.
      await client.call('phones.screen.control', { ticket }).catch(() => {})
      const page = await client.openPage(path)
      return { url: page.url, close() { page.close(); void client.call('previews.close', { ticket }).catch(() => {}) } }
    },
  }
  const stream: Stream = openStream(`phone:${id}`, source, {
    changed: () => { if (shown.stream === stream) { publish(); dress(id) } },
    dropped: () => {},
    control: () => toggle(id),
    told: (data) => {
      if (data.type === 'settings') settle(id, data.settings as Told)
      else if (data.type === 'refused') toastProblem(thrown(data.problem as Problem), { action: 'change the phone' })
    },
  }, { name: phone.name, touch: true, size: phone.size })
  shown.stream = stream
  stream.watch(shown.watch)
  stream.show(shown.views > 0)
  const Surface: Picture = Object.assign(({ width, height }: { width: number; height: number }) => {
    const screen = getRemote().phoneScreens[id]
    return StreamSurface({ id: stream.id, width, height, ...(screen?.phase === 'live' ? {} : { still: screen?.still ?? true }) })
  }, { stream: { focus: () => stream.focus(), shade: stream.shade } })
  setRemote({ pictures: { ...getRemote().pictures, [id]: Surface } })
  dress(id)
}
function end(shown: Shown) {
  shown.stream?.close()
  shown.stream = null
  undress(shown.id)
  const { [shown.id]: _picture, ...pictures } = getRemote().pictures
  setRemote({ pictures })
}
function forget(shown: Shown) {
  clearTimeout(shown.left)
  end(shown)
  open.delete(shown.id)
}
function toggle(id: string) {
  const screen = getRemote().phoneScreens[id], action = screen && controlAction(screen)
  if (action === 'take') takeControl(id)
  else if (action === 'hand-back') handBack(id)
}

/** Keeps this phone's picture coming while it is on screen. `watch`: a click doesn't take it from an agent. */
export function usePhoneScreen(phone: Pick<Phone, 'id' | 'name'>, watch = false) {
  const t = useTheme(), { id } = phone
  useEffect(() => {
    if (REMOTE_SCREENS) return
    const shown: Shown = open.get(id) ?? { id, name: phone.name, stream: null, views: 0, watch }
    open.set(id, shown)
    shown.views++
    shown.watch = watch
    clearTimeout(shown.left)
    shown.stream?.watch(watch)
    shown.stream?.show(true)
    publish()
    return () => {
      if (--shown.views) return
      shown.stream?.show(false)
      shown.left = setTimeout(() => forget(shown), LEFT_MS)
    }
  }, [id, watch])
  useEffect(() => { if (!REMOTE_SCREENS) theme(id, t) }, [id, t])
}

// ---- what a person does with it ----

type Told = Pick<PhoneSettings, 'dark' | 'text' | 'contrast' | 'stillness' | 'app'>
const PLACE_OF: Record<NonNullable<PhoneSettings['place']>, [number, number]> = {
  'San Francisco': [37.7749, -122.4194], 'New York': [40.7128, -74.006], London: [51.5074, -0.1278], Stockholm: [59.3293, 18.0686], Tokyo: [35.6762, 139.6503],
}
/** A phone doesn't say where it thinks it is. */
const settle = (id: string, said: Told) => { const all = getRemote().phoneSettings; setRemote({ phoneSettings: { ...all, [id]: { ...said, place: all[id]?.place } } }) }
const streamOfPhone = (id: string) => open.get(id)?.stream
const change = (id: string, change: Record<string, unknown>) => streamOfPhone(id)?.say({ type: 'set', change })

async function onMachine(id: string, action: string, act: (client: KybernClient) => Promise<unknown>) {
  try { await act(clientOf(id)) } catch (error) { toastProblem(error, { action, ...(isHere(id) ? {} : { machine: machineHub().set.displayName(id) }) }) }
  askAgain(id)
}
const nameOf = (id: string) => getRemote().phones.find((phone) => phone.id === id)?.name ?? 'the phone'

setPhones({
  start(id) {
    const { machine, own } = parts(id)
    starting.set(id, Date.now())
    const said = machines.get(machine)?.said?.phones.find((phone) => phone.id === own)
    if (said) said.problem = undefined
    publish()
    void onMachine(machine, `start ${nameOf(id)}`, (client) => client.call('phones.start', { phone: own }).catch((error) => { starting.delete(id); throw error }))
  },
  stop(id) {
    const { machine, own } = parts(id)
    void onMachine(machine, `turn off ${nameOf(id)}`, (client) => client.call('phones.stop', { phone: own }))
  },
  press(id, button) {
    if (button !== 'notify') return streamOfPhone(id)?.say({ type: 'press', button })
    const app = getRemote().phoneSettings[id]?.app?.id
    if (app) change(id, { notify: { app } })
  },
  set(id, patch) {
    const all = getRemote().phoneSettings, before = all[id] ?? {}
    setRemote({ phoneSettings: { ...all, [id]: { ...before, ...patch } } })
    for (const key of ['dark', 'text', 'contrast', 'stillness'] as const) if (patch[key] !== undefined) change(id, { [key]: patch[key] })
    if (patch.place) change(id, { place: PLACE_OF[patch.place] })
    const { app } = patch
    if (!app?.id) return
    const was = before.app?.may ?? []
    for (const what of new Set([...was, ...app.may])) if (was.includes(what) !== app.may.includes(what)) change(id, { may: { app: app.id, what, on: app.may.includes(what) } })
  },
  look: (id) => streamOfPhone(id)?.say({ type: 'look' }),
  shoot(id, threadId) {
    const { machine, own } = parts(id), name = nameOf(id)
    void onMachine(machine, `take a screenshot of ${name}`, async (client) => {
      const { png } = await client.call('phones.screenshot', { phone: own })
      const there = attachToComposer(`thread:${threadId}`, { name: `${name}.png`, mediaType: 'image/png', data: new Uint8Array(Buffer.from(png, 'base64')) })
      // In a tab of its own nobody sees the message it went to.
      if (!there) toast.success('Screenshot added to the message')
    })
  },
  fix(id, need) {
    void onMachine(id, 'set up phones', async (client) => { const { url } = await client.call('phones.fix', need ? { need } : {}); if (url) openQuietly(url) })
  },
  reconnect(id) {
    const phone = getRemote().phones.find((one) => one.id === id)
    if (phone?.problem && !phone.on) return this.start(id)
    askAgain(parts(id).machine)
    streamOfPhone(id)?.retry()
  },
  take: (id) => streamOfPhone(id)?.take(),
  give: (id) => streamOfPhone(id)?.give(),
  // Of desktops.
  wake() {}, resize() {},
})
