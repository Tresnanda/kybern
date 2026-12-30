// Agent event toasts and system notifications (desktop `state/rpc.ts` `announce`): a turn that finishes or fails, or an agent
// that needs an approval or an answer, while the reader is not looking at that thread. Which events count, what they say and
// what they open is `agentNotices.ts`; this wires it to the daemons, the window and the notification centre.
//
// Finished and failed toasts last 6 s; approval and question toasts stay until answered, and go once the reader looks at the
// thread that shows the card.
import type { MachineId, Settings, ThreadEvent, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { startReceivedNotices } from '../machines/utilities.ts'
import { openThread } from '../nav/history.ts'
import { onLiveEvent } from '../nav/live.ts'
import { getNav, subscribeNav } from '../nav/store.ts'
import { notifications } from '../native/notifications.ts'
import { isWindowVisible } from '../native/visibility.ts'
import { mainThreadOf, onRequestsChanged, requestWaits, summonAgentRequest } from '../requests/surfaced.ts'
import { getClient, getPane, getPaneIds, getState, subscribe, type StateThread } from '../state.ts'
import { createAgentNotices, type NoticeTarget } from './agentNotices.ts'
import { environmentKey } from './environment.ts'
import { toast } from './toasts.tsx'
import { isWindowFocused } from './window.ts'

const DONE_MS = 6000
const debug = (...line: unknown[]) => { if (process.env.KYBERN_DEBUG_NOTIFICATIONS) console.error('[notifications]', ...line) }

const listed = (id: ThreadId, machineId?: MachineId) => getState().threads.find((t) => t.id === id && (!machineId || (t as StateThread).machineId === machineId))

/** What a notification from before this window remembers: its group is the thread that asked, an agent's among them. */
function targetOf(id: string): NoticeTarget | null {
  const own = listed(id) as StateThread | undefined
  if (own) return { threadId: id, ...(own.machineId ? { machineId: own.machineId } : {}) }
  const child = getNav().children[id] as StateThread | undefined
  if (!child) return null
  const main = mainThreadOf(id, child.machineId)
  // An agent whose main thread isn't known here has only its own thread to open.
  if (!main || main instanceof Promise) return { threadId: id, ...(child.machineId ? { machineId: child.machineId } : {}) }
  return { threadId: main.root.id, ...(main.root.machineId ? { machineId: main.root.machineId } : {}), agentId: id }
}

/** An agent's request is answered in the thread it works for: that thread opens, with the agent's card up. */
function openTarget({ threadId, machineId, agentId }: NoticeTarget) {
  if (agentId) summonAgentRequest(threadId, agentId)
  openThread(threadId, machineId)
}

let started = false
let owner: ReturnType<typeof getClient> = null
let stops: (() => void)[] = []
/** Follow every daemon's events. Called once by the app shell, after `startLive()`. */
export function startAgentToasts() {
  const client = getClient()
  if (!client) return
  if (started && owner === client) return
  for (const stop of stops) stop()
  stops = []
  owner = client
  started = true
  // Files that arrive from another machine (U1): a notice with Show in folder.
  try { stops.push(startReceivedNotices()) } catch { /* the machine hub is not ready: no notices */ }

  const targets = new Map<string, { environment: string; target: NoticeTarget }>()
  stops.push(notifications.onClick(id => {
    // A click on a post older than the remembered ones reports its group, which is the thread (`group` below).
    const kept = targets.get(id)
    const target = kept ? kept.target : targetOf(id)
    // The native delegate activates the app/window. Never open a thread on a
    // different daemon after an environment switch.
    if (target && (!kept || kept.environment === environmentKey())) openTarget(target)
  }))

  let enabled = true
  const readSettings = (settings: Settings | undefined) => {
    if (settings) enabled = settings.notifications !== false
  }
  const load = () => void client.call('settings.get', {}).then(readSettings, () => {})
  stops.push(client.onNotification('settings.changed', (params) => readSettings((params as { settings?: Settings } | null)?.settings)))
  stops.push(client.onStatus((status) => {
    if (status === 'open') load()
  }))
  if (client.status === 'open') load()

  const onHome = () => { const nav = getNav(); return nav.page === 'home' && !nav.settingsOpen }
  let watch: ReturnType<typeof setInterval> | null = null
  const notices = createAgentNotices({
    startedAt: Date.now(),
    enabled: () => enabled,
    thread: listed,
    mainThread: mainThreadOf,
    onScreen: (id) => onHome() && (getState().selectedId === id || getPaneIds().some((paneId) => getPane(paneId)?.selectedId === id)),
    selected: (id) => onHome() && getState().selectedId === id && isWindowVisible() && isWindowFocused(),
    windowVisible: isWindowVisible,
    windowFocused: isWindowFocused,
    toast: ({ id, title, body, target }, stays) => toast(title, { id, description: body, duration: stays ? Infinity : DONE_MS, action: { label: 'Open thread', onClick: () => openTarget(target) } }),
    dismissToast: (id) => toast.dismiss(id),
    async post({ id, title, body, target }, group, still) {
      targets.set(id, { environment: environmentKey(), target })
      if (targets.size > 256) targets.delete(targets.keys().next().value!)
      try {
        const status = await notifications.requestPermission()
        if (status !== 'granted' || getClient() !== client || !still()) { debug('not posted', status); return false }
        const posted = await notifications.post({ id, title, body, group })
        debug('posted', posted, id, title, body)
        return posted
      } catch (error) {
        console.error('[notifications]', error)
        return false
      }
    },
    dismissPost: (group) => void notifications.dismiss(group),
    requestWaits,
    // Window focus has no event here, so a short check runs only while a waiting toast is up.
    waitingChanged: (some) => {
      if (watch) clearInterval(watch)
      watch = some ? setInterval(() => notices.clearViewed(), 1000) : null
    },
  })
  const onEvent = (event: ThreadEvent, machineId?: MachineId) => { if (getClient() === client) notices.event(event, machineId) }
  stops.push(
    onLiveEvent((event) => onEvent(event)),
    // The threads of the other machines stand in the same list, so they tell the same things.
    machineHub().onMachineEvent((machineId, event) => onEvent(event, machineId)),
    subscribeNav(() => notices.clearViewed()),
    subscribe(() => notices.clearViewed()),
    onRequestsChanged(() => notices.clearAnswered()),
    () => { if (watch) clearInterval(watch); watch = null },
  )
}
