// The desktops of sandboxes: which one a thread sees, its stream from the daemon, and how long that stays open. A desktop is asked
// for by a thread in its sandbox, over the machine that keeps it, so a client never learns the box's address. Looking at a sleeping box never wakes
// it: the stream begins once it is awake.
import { useEffect } from 'react'
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { sandboxPrice } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { SandboxListItem } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { toastProblem } from '../problems/toast.ts'
import { readSandboxes } from '../sandboxes/list.ts'
import { toast } from '../shell/toasts.tsx'
import { subscribeTabs, threadHasTab } from '../split/store.ts'
import { callThread, machineOfThreadId, requireThreadClient, threadClient } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { toggleControl } from './ControlPill.tsx'
import { REMOTE_SCREENS } from './flag.ts'
import type { RemoteScreen } from './model.ts'
import type { DesktopTarget } from './projectDesktops.ts'
import { getRemote, setDesktops, setRemote, type Picture } from './store.ts'
import { dresser } from './stream/mark.ts'
import { openStream, type DroppedFile, type Stream } from './stream/stream.ts'
import { StreamSurface } from './stream/Surface.tsx'

/** Nobody has looked at it for this long. A person's control ends by itself after as long, so nothing is taken from them. */
const LEFT_MS = 60_000

interface Desktop { id: string; /** How it is asked for. */ target: DesktopTarget; /** The threads that show it, and the tab of each. */ shownBy: Map<string, string>; stream: Stream | null; /** Stops listening for its machine's connection. */ unwatch?: () => void; views: number; left?: ReturnType<typeof setTimeout>; price?: string }
const open = new Map<string, Desktop>()
const { dress, forget: undress, theme } = dresser((id) => open.get(id)?.stream)
const FRESH: RemoteScreen = { phase: 'connecting', size: { width: 1280, height: 800 }, mine: false }

function show(id: string, patch: Partial<RemoteScreen>) {
  const { desktops } = getRemote()
  setRemote({ desktops: { ...desktops, [id]: { ...(desktops[id] ?? FRESH), ...patch } } })
}

/** The machine to ask. A thread that isn't listed here, such as an agent's, doesn't say which one has it. */
const machineOf = ({ home, threadId }: DesktopTarget) => home ?? machineOfThreadId(threadId) ?? machineHub().localMachineId

function begin(desktop: Desktop) {
  const { id, target: { name: sandbox } } = desktop
  const source = {
    async open() {
      // The one it was asked for by before may be gone.
      const { target } = desktop, thread_id = target.threadId
      const client = requireThreadClient(thread_id, machineOf(target))
      const { ticket, path } = await client.call('sandbox.screen.open', { thread_id })
      // Without the right to use it, it is there to look at.
      await client.call('sandbox.screen.control', { thread_id, ticket }).catch(() => {})
      const page = await client.openPage(path)
      return { url: page.url, close() { page.close(); void client.call('previews.close', { ticket }).catch(() => {}) } }
    },
  }
  const stream = desktop.stream = openStream(`screen:${id}`, source, {
    changed: (view) => {
      if (desktop.stream !== stream && desktop.stream) return
      show(id, {
        phase: view.phase, size: view.size, agent: view.agent, mine: view.mine, resizable: view.resizable, sound: view.sound, first: view.first, still: view.still, error: view.error,
        detail: view.error === undefined ? undefined : describeProblem(view.error, { action: 'show the desktop' }).detail,
      })
      dress(id)
    },
    dropped: (file) => tellDropped(file, sandbox),
    control: () => void toggleControl(id),
  }, { name: `Desktop of ${sandbox}` })
  desktop.unwatch = threadClient(desktop.target.threadId, machineOf(desktop.target))?.onStatus((status) => { if (status === 'open') stream.hurry() })
  const Shown: Picture = Object.assign(({ width, height }: { width: number; height: number }) => {
    const screen = getRemote().desktops[id]
    return StreamSurface({ id: stream.id, width, height, ...(screen?.phase === 'live' ? {} : { still: screen?.still ?? true }) })
  }, { stream: { focus: () => stream.focus(), shade: stream.shade } })
  show(id, FRESH)
  setRemote({ pictures: { ...getRemote().pictures, [id]: Shown } })
  dress(id)
}
function end(desktop: Desktop) {
  desktop.unwatch?.()
  desktop.stream?.close()
  desktop.stream = null
  undress(desktop.id)
}
function forget(desktop: Desktop) {
  clearTimeout(desktop.left)
  end(desktop)
  open.delete(desktop.id)
  const { [desktop.id]: _screen, ...desktops } = getRemote().desktops, { [desktop.id]: _picture, ...pictures } = getRemote().pictures
  setRemote({ desktops, pictures })
}
// Closing the tab gives the screen back at once.
const hasTab = (desktop: Desktop) => [...desktop.shownBy].some(([threadId, tab]) => threadHasTab(threadId, tab))
subscribeTabs(() => { for (const desktop of open.values()) if (!desktop.views && !hasTab(desktop)) forget(desktop) })

/** Keeps a desktop connected while the tab `tab` of the thread `viewer` shows it, and for a while after. */
export function useDesktop(target: DesktopTarget | null, viewer: string, tab: string): string | null {
  const id = target?.id ?? null, stage = target?.stage, t = useTheme()
  useEffect(() => {
    if (REMOTE_SCREENS || !id) return
    const desktop: Desktop = open.get(id) ?? { id, target: target!, shownBy: new Map(), stream: null, views: 0 }
    open.set(id, desktop)
    desktop.shownBy.set(viewer, tab)
    desktop.views++
    clearTimeout(desktop.left)
    desktop.stream?.show(true)
    return () => {
      if (--desktop.views) return
      desktop.stream?.show(false)
      desktop.left = setTimeout(() => forget(desktop), LEFT_MS)
      if (!hasTab(desktop)) forget(desktop)
    }
  }, [id, viewer, tab])
  const awake = stage === 'working' || stage === 'idle'
  useEffect(() => {
    const desktop = id && !REMOTE_SCREENS ? open.get(id) : undefined
    if (!desktop) return
    desktop.target = target!
    if (awake) { if (!desktop.stream) begin(desktop) }
    else {
      end(desktop)
      show(desktop.id, { ...FRESH, phase: stage === 'asleep' ? 'off' : 'starting' })
      if (stage === 'asleep') void priceOf(desktop, target!)
    }
  }, [id, awake, stage, target?.threadId])
  useEffect(() => { if (id && !REMOTE_SCREENS) theme(id, t) }, [id, t])
  return id
}

async function priceOf(desktop: Desktop, { price: known, box }: DesktopTarget) {
  const mine = known ? undefined : (await readSandboxes().catch((): SandboxListItem[] => [])).find((one) => one.box_id === box)
  const price = known ?? (mine && sandboxPrice(mine))
  if (price && getRemote().desktops[desktop.id]) show(desktop.id, { price })
}

function tellDropped({ name, status, kept }: DroppedFile, sandbox: string) {
  if (kept) toast.success(`Copied to Downloads in ${sandbox}`, { description: kept })
  else if (status === 507) toast.problem('The sandbox’s disk is full', { description: `${name} wasn’t copied. Delete something there, then drop it again.` })
  else if (status === 413) toast.problem(`${name} is too large to copy`, { description: 'Files can have up to 2 GB.' })
  else if (status === 403) toast.problem('You can only watch this desktop', { description: `${name} wasn’t copied.` })
  else if (status === 400) toast.problem(`${name} can’t be copied`, { description: 'Folders and hidden files don’t work here. Give it another name, or zip the folder.' })
  else toast.problem(`${name} wasn’t copied`, { description: 'Check your connection, then drop it again.' })
}

setDesktops({
  wake: (id) => {
    const desktop = open.get(id)
    if (!desktop) return
    show(id, { phase: 'starting' })
    const { target } = desktop
    callThread(target.threadId, 'sandbox.wake', { thread_id: target.threadId }, machineOf(target)).catch((error) => {
      if (getRemote().desktops[id]?.phase === 'starting') show(id, { phase: 'off' })
      toastProblem(error, { action: 'wake the sandbox' })
    })
  },
  reconnect: (id) => open.get(id)?.stream?.retry(),
  resize: (id, size) => open.get(id)?.stream?.resize(size),
  take: (id) => open.get(id)?.stream?.take(),
  give: (id) => open.get(id)?.stream?.give(),
  mute: (id, on) => open.get(id)?.stream?.mute(on),
  // Of phones.
  start() {}, stop() {}, press() {}, set() {}, fix() {},
})
