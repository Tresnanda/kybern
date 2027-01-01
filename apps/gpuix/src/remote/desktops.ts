// The desktops of sandboxes: which one a thread sees, its stream from the daemon, and how long that stays open. A desktop is asked
// for by a thread, over the machine that keeps it, so a client never learns the box's address. Looking at a sleeping box never wakes
// it: the stream begins once it is awake.
import { useEffect } from 'react'
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { sandboxPrice } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { SandboxListItem, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { toastProblem } from '../problems/toast.ts'
import { PROVIDER_IMAGES, PROVIDER_VECTORS } from '../providerMarks.ts'
import { readSandboxes } from '../sandboxes/list.ts'
import { toast } from '../shell/toasts.tsx'
import { subscribeTabs, threadHasTab } from '../split/store.ts'
import { callThread, requireThreadClient, threadClient } from '../state.ts'
import type { Theme } from '../theme.ts'
import { useTheme } from '../ui.tsx'
import { toggleControl } from './ControlPill.tsx'
import { REMOTE_SCREENS } from './flag.ts'
import type { RemoteScreen } from './model.ts'
import { desktopId, getRemote, setDesktops, setRemote, type Picture } from './store.ts'
import { openStream, type DroppedFile, type Stream } from './stream/stream.ts'
import { StreamSurface } from './stream/Surface.tsx'

/** Nobody has looked at it for this long. A person's control ends by itself after as long, so nothing is taken from them. */
const LEFT_MS = 60_000

interface Desktop { id: string; threadId: string; stream: Stream | null; /** Stops listening for its machine's connection. */ unwatch?: () => void; views: number; left?: ReturnType<typeof setTimeout>; price?: string }
const open = new Map<string, Desktop>()
const FRESH: RemoteScreen = { phase: 'connecting', size: { width: 1280, height: 800 }, mine: false }

function show(id: string, patch: Partial<RemoteScreen>) {
  const { desktops } = getRemote()
  setRemote({ desktops: { ...desktops, [id]: { ...(desktops[id] ?? FRESH), ...patch } } })
}

/** `sandbox`: what it is called. */
function begin(desktop: Desktop, sandbox: string) {
  const { id, threadId } = desktop
  const source = {
    async open() {
      const client = requireThreadClient(threadId)
      const { ticket, path } = await client.call('sandbox.screen.open', { thread_id: threadId })
      // Without the right to use it, it is there to look at.
      await client.call('sandbox.screen.control', { thread_id: threadId, ticket }).catch(() => {})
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
      if (view.agent?.provider !== dressed.get(id)?.provider) dress(id)
    },
    dropped: (file) => tellDropped(file, sandbox),
    control: () => void toggleControl(id),
  }, { name: `Desktop of ${sandbox}` })
  desktop.unwatch = threadClient(threadId)?.onStatus((status) => { if (status === 'open') stream.hurry() })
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
  dressed.delete(desktop.id)
}
function forget(desktop: Desktop) {
  clearTimeout(desktop.left)
  end(desktop)
  open.delete(desktop.id)
  const { [desktop.id]: _screen, ...desktops } = getRemote().desktops, { [desktop.id]: _picture, ...pictures } = getRemote().pictures
  setRemote({ desktops, pictures })
}
// Closing the tab gives the screen back at once.
subscribeTabs(() => { for (const desktop of open.values()) if (!desktop.views && !threadHasTab(desktop.threadId, 'desktop')) forget(desktop) })

/** Keeps the thread's desktop connected while a tab shows it, and for a while after. */
export function useDesktop(thread: Thread): string | null {
  const id = desktopId(thread), t = useTheme()
  const { stage } = thread.sandbox ?? {}, name = thread.sandbox?.name || 'the sandbox'
  useEffect(() => {
    if (REMOTE_SCREENS || !id) return
    const desktop = open.get(id) ?? { id, threadId: thread.id, stream: null, views: 0 }
    open.set(id, desktop)
    desktop.views++
    clearTimeout(desktop.left)
    desktop.stream?.show(true)
    return () => {
      if (--desktop.views) return
      desktop.stream?.show(false)
      desktop.left = setTimeout(() => forget(desktop), LEFT_MS)
      if (!threadHasTab(thread.id, 'desktop')) forget(desktop)
    }
  }, [id, thread.id])
  const awake = stage === 'working' || stage === 'idle'
  useEffect(() => {
    const desktop = id && !REMOTE_SCREENS ? open.get(id) : undefined
    if (!desktop) return
    if (awake) { if (!desktop.stream) begin(desktop, name) }
    else {
      end(desktop)
      show(desktop.id, { ...FRESH, phase: stage === 'asleep' ? 'off' : 'starting' })
      if (stage === 'asleep') void priceOf(desktop, thread)
    }
  }, [id, awake, stage])
  useEffect(() => { if (id && !REMOTE_SCREENS) { theme = t; dress(id) } }, [id, t])
  return id
}

async function priceOf(desktop: Desktop, thread: Thread) {
  const mine = (await readSandboxes().catch((): SandboxListItem[] => [])).find((one) => one.box_id === thread.sandbox?.box_id)
  const price = mine && sandboxPrice(mine)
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

// ---- the agent's mark in the web view, as `ProviderMark` draws it ----

let theme: Theme | null = null
const dressed = new Map<string, { provider?: string; theme: Theme }>()
function dress(id: string) {
  const stream = open.get(id)?.stream
  if (!stream || !theme) return
  const provider = stream.view.agent?.provider, known = dressed.get(id)
  if (known && known.provider === provider && known.theme === theme) return
  dressed.set(id, { provider, theme })
  void markOf(provider, theme).then((mark) => stream.look({ mark, background: theme!.content, popover: theme!.popover, text: theme!.text }))
}
async function markOf(kind: string | undefined, t: Theme): Promise<string> {
  if (!kind) return ''
  const image = kind === 'opencode' ? PROVIDER_IMAGES.opencode[t.variant] : kind === 'omp' || kind === 'antigravity' ? PROVIDER_IMAGES[kind] : null
  if (image) return `<img alt="" width="13" height="13" src="data:image/png;base64,${Buffer.from(await Bun.file(image).arrayBuffer()).toString('base64')}">`
  const vector = PROVIDER_VECTORS[kind]
  if (!vector) return ''
  const colour = kind === 'claude-code' ? '#D97757' : t.text
  return `<span style="width:13px;height:13px;background:${colour};-webkit-mask:url(data:image/svg+xml;base64,${Buffer.from(vector).toString('base64')}) center/contain no-repeat"></span>`
}

setDesktops({
  wake: (id) => {
    const desktop = open.get(id)
    if (!desktop) return
    show(id, { phase: 'starting' })
    callThread(desktop.threadId, 'sandbox.wake', { thread_id: desktop.threadId }).catch((error) => {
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
