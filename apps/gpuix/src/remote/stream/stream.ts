// A remote screen that is connected: its web view, its connection, and what the app knows of it. The sandbox's desktop uses it
// (`../desktops.ts`), and any other screen can that speaks the same way. It knows no threads, sandboxes or tickets.
//
// THE OTHER SIDE is an address (`StreamSource.open`), asked for again for every try:
//
//   <address>/stream   a WebSocket. Binary messages are screen-relay's `nsl1`: pictures (H.264 Constrained Baseline, Annex B; the
//                      first of a connection, and of each new number in a header, is a key picture), the pointer's shape and sound
//                      come; acknowledgements, input records and the choice of tracks go. Text messages are JSON:
//     comes  {type:'state', live, first?, agent?: {provider, name, thread, call?}, mine, resizable}   before the first picture and after a change
//            {type:'pointer', x, y}        where the agent's pointer is, in the screen's pixels
//            {type:'cursor', name}         the pointer's shape by its CSS name, for a web view that can't show pictures of one
//            {type:'clipboard', text}      something was copied there
//            {type:'failed', problem}      there will be no picture; `retry` tries again
//            a phone's own (`../phones.ts`): {type:'touch', x, y} where the agent touched it, as shares of the picture,
//            {type:'turn', quarters} how far to turn the pictures, and what goes to `StreamEvents.told`
//     goes   {type:'take'} {type:'give'} {type:'resize', width, height} {type:'clipboard', text} {type:'retry'}
//   <address>/file?name=   POST, the bytes of a file that was dropped on the screen. It answers {name}: what it is called there.
//
// THE PAGE (`page.html`) decodes, draws and takes input, because pictures and keys must not pass through this process. Which
// decoder it uses:
//
//   macOS, Windows   the web view's own (WebCodecs `VideoDecoder`), on the graphics hardware where the system has a decoder for it
//   Linux            `decoder/h264.wasm`: Kybern's WPE WebKit is built without media. It is also what the other two fall back to
//
// THE VIEW is `StreamSurface` (`Surface.tsx`): it only says where the web view is. A stream outlives it, so that a tab that is not
// in front keeps what the person has; `show(false)` stops the pictures meanwhile.
import { errorMessage } from '../../../../../packages/kybern-client/src/problem.ts'
import type { ToolCall } from '../../../../../packages/kybern-client/src/types.ts'
import { webHost, type WebEvent } from '../../native/webview.ts'
import { readClipboardText, writeClipboardText } from '../../platform/os.ts'
import type { Size } from '../model.ts'
import { joinParts, type Part } from './parts.ts'
import { startSpeaker } from './speaker.ts'
import pageText from './page.html' with { type: 'text' }
import wasm from './decoder/h264.wasm' with { type: 'file' }

// Bun's types know HTML only as something to serve.
const page = pageText as unknown as string

export interface StreamSource {
  /** An address that works now. What it rejects with is shown once nothing has come for a while. */
  open(): Promise<{ url: string; close(): void }>
}
export interface StreamAgent { provider: string; name: string; /** Whose agent it is. */ thread?: string; /** What it does now. */ call?: ToolCall }
export interface StreamView {
  /** `reconnecting` and `lost` keep the last picture in `still`. `failed`: the other side said why. */
  phase: 'connecting' | 'live' | 'reconnecting' | 'lost' | 'failed'
  size: Size
  agent?: StreamAgent
  mine: boolean
  resizable: boolean
  /** Set while something plays there, and while it is muted. */
  sound?: 'on' | 'muted'
  /** The other side gets ready for the first time, which takes longer. */
  first: boolean
  still?: string
  /** What the last try ended with. */
  error?: unknown
  /** Which decoder runs, for checks. */
  decoder?: string
}
export interface DroppedFile { name: string; status: number; kept?: string }
export interface StreamEvents {
  changed(view: StreamView): void
  /** A file that was dropped on the screen is there, or isn't. */
  dropped(file: DroppedFile): void
  /** ⌘. or Ctrl+. was pressed in the picture while an agent uses the screen. It never goes there. */
  control(): void
  /** What only this kind of screen says. */
  told?(data: { type: string } & Record<string, unknown>): void
}
export interface Stream {
  readonly id: string
  readonly view: StreamView
  show(on: boolean): void
  /** While it is only watched, a click doesn't take it from an agent. */
  watch(on: boolean): void
  /** What only this kind of screen is asked. */
  say(data: { type: string } & Record<string, unknown>): void
  take(): void
  give(): void
  mute(on: boolean): void
  resize(size: Size): void
  retry(): void
  /** The line is back: the next try is due now, and not once its pause is over. */
  hurry(): void
  focus(): void
  /** A shortcut that the app would else take, for the machine there. */
  press(key: string, modifiers: { ctrl?: boolean; shift?: boolean; alt?: boolean; cmd?: boolean }): void
  drop(paths: readonly string[]): void
  /** Something of the app lies on the picture, in points from its corner. Where the web view covers the app, the page draws its shadow. */
  shade(box: { x: number; y: number; width: number; height: number; radius: number } | null): void
  /** The agent's mark beside its pointer, and the colours around it. */
  look(look: { mark: string; background: string; popover: string; text: string }): void
  close(): void
}

/** A short gap is no news: the last picture stays as if nothing was. */
const SAID_AFTER = 2000
/** From here on it isn't likely to come back by itself, though it is still tried. */
const LOST_AFTER = 20_000
/** The other side is there and has no picture yet: a phone that still starts takes this long on a busy computer. */
const SLOW_AFTER = 75_000
const PAUSES = [0, 300, 700, 1500, 3000, 5000]
/** Pictures that can't be read come from a new connection only so often, or it would go round and round. */
const FAULT_FORGOTTEN = 30_000

const all = new Map<string, Stream>()
export const streamOf = (id: string): Stream | undefined => all.get(id)
/** The stream whose web view has the keyboard. */
let keyboard: Stream | null = null
export const streamWithKeyboard = (): Stream | null => keyboard

let decoderBytes: Promise<string> | null = null
async function documentFor(url: string): Promise<string> {
  decoderBytes ??= Bun.file(wasm).arrayBuffer().then((bytes) => Buffer.from(bytes).toString('base64'))
  const { origin } = new URL(url)
  return page.replace('WASM_BASE64', await decoderBytes).replace('CONNECT', `${origin} ${origin.replace(/^http/, 'ws')}`)
}

export function openStream(id: string, source: StreamSource, events: StreamEvents, options: { /** What a screen reader calls it. */ name: string; /** A phone: fingers, not a pointer. */ touch?: boolean; /** What it has until a picture says so. */ size?: Size }): Stream {
  let view: StreamView = { phase: 'connecting', size: options.size ?? { width: 1280, height: 800 }, mine: false, resizable: false, first: false }
  let closed = false, ready = false, generation = 0, tries = 0, shown = true, watched = false, muted = false, origin = ''
  let seen = false, live = false, there = false, downSince = Date.now(), faults = 0, faultAt = 0
  let address: { url: string; close(): void } | null = null
  let again: ReturnType<typeof setTimeout> | undefined, clock: ReturnType<typeof setInterval> | undefined
  let look: Parameters<Stream['look']>[0] | null = null
  let shadow: Parameters<Stream['shade']>[0] = null
  // Linux draws the web view in the app's own scene, so the app's shadow is on it already.
  const shaded = () => (process.platform === 'linux' ? null : shadow)
  const speaker = startSpeaker()
  const join = joinParts()
  const change = (patch: Partial<StreamView>) => {
    if (closed) return
    const before = view
    view = { ...view, ...patch }
    if (Object.keys(patch).some((key) => before[key as keyof StreamView] !== view[key as keyof StreamView])) events.changed(view)
  }
  const post = (data: Record<string, unknown>) => { if (ready) webHost.send(id, data) }
  const say = (data: Record<string, unknown>) => post({ kind: 'say', data })

  /** What to call the time without a picture. The view stays `live` for the first moment of it: the picture stands still, and saying
   *  so would only flicker. */
  function wait() {
    if (live || view.phase === 'failed') return
    const gone = Date.now() - downSince
    if (gone >= (there ? SLOW_AFTER : LOST_AFTER) && !view.first) change({ phase: 'lost' })
    else if (seen && gone >= SAID_AFTER && view.phase !== 'lost') change({ phase: 'reconnecting' })
  }
  function down() {
    live = false
    if (!downSince) downSince = Date.now()
    clock ??= setInterval(wait, 250)
  }
  function up() {
    downSince = 0; tries = 0; seen = live = true
    clearInterval(clock); clock = undefined
    change({ phase: 'live', still: undefined, error: undefined, first: false })
  }
  async function connect() {
    clearTimeout(again)
    again = undefined
    address?.close()
    address = null
    try {
      const next = await source.open()
      if (closed) return next.close()
      address = next
      const at = new URL(next.url).origin
      // A web view may only reach the address it was made with.
      if (at !== origin) { await create(next.url); origin = at }
      else start()
    } catch (error) {
      change({ error })
      later()
    }
  }
  function later() {
    down()
    clearTimeout(again)
    if (!closed) again = setTimeout(() => { again = undefined; void connect() }, PAUSES[Math.min(Math.max(tries++, faults - 1), PAUSES.length - 1)])
  }
  async function create(url: string) {
    const html = await documentFor(url)
    if (closed) return
    if (generation) webHost.destroy(id)
    ready = false
    generation = webHost.createScreen(id, html)
  }
  function start() {
    if (!ready || !address) return
    post({ kind: 'show', on: shown })
    post({ kind: 'sound', on: !muted })
    post({ kind: 'watch', on: watched })
    post({ kind: 'touch', on: !!options.touch })
    post({ kind: 'name', name: options.name })
    dress()
    post({ kind: 'shade', box: shaded() })
    post({ kind: 'open', url: `${address.url.replace(/^http/, 'ws').replace(/\/$/, '')}/stream` })
  }
  function dress() {
    if (!ready || !look) return
    webHost.theme(id, { background: look.background, popover: look.popover, text: look.text })
    post({ kind: 'mark', svg: look.mark })
  }
  function hear(event: WebEvent) {
    if (event.id !== id || closed || (event.generation !== undefined && event.generation !== generation)) return
    if (event.type === 'failed' || event.type === 'terminated') {
      // The page is made anew with the next try.
      origin = ''; ready = false
      change({ error: new Error(event.message || 'The web view ended.') })
      return later()
    }
    if (event.type !== 'message' || !event.data) return
    let data = event.data as Record<string, unknown> & { kind?: string }
    if (data.kind === 'part') {
      const whole = join(data as unknown as Part)
      if (!whole) return
      data = whole
    }
    switch (data.kind) {
      case 'ready': ready = true; start(); break
      case 'picture': up(); break
      case 'focus': if (data.on) keyboard = stream; else if (keyboard === stream) keyboard = null; break
      case 'size': change({ size: { width: data.width as number, height: data.height as number } }); break
      case 'still': change({ still: data.image as string }); break
      case 'decoder': change({ decoder: data.name as string }); break
      case 'broken':
        faults = Date.now() - faultAt > FAULT_FORGOTTEN ? 1 : faults + 1
        faultAt = Date.now()
        change({ error: new Error(String(data.reason)) })
        break
      case 'ended':
        there = false
        if (Date.now() - faultAt > FAULT_FORGOTTEN) faults = 0
        speaker.stop()
        change({ mine: false, agent: undefined, resizable: false, sound: undefined })
        if (view.phase === 'failed') change({ phase: 'connecting' })
        later()
        break
      case 'told': told(data.data as Told); break
      case 'sound': if (!muted) change({ sound: data.playing ? 'on' : undefined }); if (!data.playing) speaker.stop(); break
      case 'pcm': speaker.play(Buffer.from(data.data as string, 'base64')); break
      case 'paste': void readClipboardText().catch(() => '').then((text) => post({ kind: 'pasted', text })); break
      case 'control': events.control(); break
      case 'file': events.dropped(data as unknown as DroppedFile); break
    }
  }
  type Told = { type: 'state'; live: boolean; first?: boolean; agent?: StreamAgent; mine: boolean; resizable: boolean } | { type: 'clipboard'; text: string } | { type: 'failed'; problem: unknown } | { type: 'pointer' | 'cursor' | 'settings' | 'refused' }
  function told(data: Told) {
    if (data.type === 'state') {
      const { agent } = view
      const same = agent && data.agent && agent.provider === data.agent.provider && agent.name === data.agent.name && agent.thread === data.agent.thread && agent.call?.id === data.agent.call?.id
      if (view.phase === 'failed') { downSince = Date.now(); change({ phase: seen ? 'reconnecting' : 'connecting', error: undefined }) }
      change({ agent: same ? agent : data.agent, mine: data.mine, resizable: data.resizable, first: !!data.first })
      there = data.live
      if (!data.live) down()
    } else if (data.type === 'clipboard') void writeClipboardText(data.text).catch(() => {})
    else if (data.type !== 'failed') events.told?.(data as { type: string })
    else { clearInterval(clock); clock = undefined; change({ phase: 'failed', error: { data: { problem: data.problem } }, first: false }) }
  }
  const stop = webHost.subscribe(hear)
  down()
  void connect()

  const stream: Stream = {
    id,
    get view() { return view },
    show(on) { if (on === shown) return; shown = on; post({ kind: 'show', on }); if (!on && keyboard === stream) keyboard = null },
    watch(on) { if (on === watched) return; watched = on; post({ kind: 'watch', on }) },
    say,
    take() { say({ type: 'take' }) },
    give() { say({ type: 'give' }) },
    mute(on) { muted = on; if (on) speaker.stop(); post({ kind: 'sound', on: !on }); change({ sound: on ? 'muted' : 'on' }) },
    resize({ width, height }) { say({ type: 'resize', width, height }) },
    retry() {
      if (view.phase === 'failed') { say({ type: 'retry' }); change({ phase: 'connecting', error: undefined }); return }
      downSince = Date.now(); tries = faults = 0
      change({ phase: seen ? 'reconnecting' : 'connecting' })
      void connect()
    },
    hurry() { if (again !== undefined) { clearTimeout(again); again = undefined; tries = 0; void connect() } },
    focus() { webHost.focus(id) },
    press(key, modifiers) { post({ kind: 'key', key, flags: (modifiers.ctrl ? 1 : 0) | (modifiers.shift ? 2 : 0) | (modifiers.alt ? 4 : 0) | (modifiers.cmd ? 8 : 0) }) },
    drop(paths) {
      const to = address?.url.replace(/\/$/, '')
      if (!to) return
      for (const path of paths) {
        const name = path.split(/[\\/]/).pop() ?? path
        void fetch(`${to}/file?name=${encodeURIComponent(name)}`, { method: 'POST', body: Bun.file(path) })
          .then(async (answer) => events.dropped({ name, status: answer.status, ...(answer.ok ? { kept: ((await answer.json()) as { name: string }).name } : {}) }))
          .catch((error) => { console.error('[screen] drop', errorMessage(error)); events.dropped({ name, status: 0 }) })
      }
    },
    shade(box) { shadow = box; post({ kind: 'shade', box: shaded() }) },
    look(next) { look = next; dress() },
    close() {
      if (closed) return
      post({ kind: 'close' })
      closed = true
      stop(); speaker.stop()
      clearTimeout(again); clearInterval(clock)
      if (keyboard === stream) keyboard = null
      all.delete(id)
      if (generation) webHost.destroy(id)
      address?.close()
    },
  }
  all.set(id, stream)
  return stream
}

