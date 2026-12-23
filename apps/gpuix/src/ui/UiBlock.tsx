// A ```ui fence in a reply, drawn natively (design: docs/design/intelligent-ui.md, kept outside the repository).
//
//   UiBlock                    one fence: owns the session (from the bounded cache), feeds it the fence text as it
//   │                          streams, pauses it offscreen, implements UiHost with the thread's real paths
//   └─ UiBlockView             a session's state: the tree in a UiContext, or the source with a note when it failed
//      └─ Flow                 the parts, spaced by role; one that streams in fades in once (`render/flow.tsx`)
//         └─ UiNodeView (memo) one node → its kit renderer (`render/`)
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import type { UiBlockSession, UiHost, UiHostAction, UiJson } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { uiBlockKey, unshownAnswer, type UiBlockReplies } from '../../../../packages/kybern-client/src/ui/replies.ts'
import type { ReplySource } from '../../../../packages/kybern-client/src/userInput.ts'
import { uiOpensWithTitle } from '../../../../packages/kybern-client/src/ui/sheet.ts'
import { useAfter } from '../dock/loading.tsx'
import { Button } from '../kit/Button.tsx'
import { useDetails } from '../kit/Problem.tsx'
import { observeElementBounds } from '../native/layout.ts'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { useApp, usePaneAccess } from '../state.ts'
import { T } from '../transcript/glyphs.ts'
import { CodeChunk, CodeHeader } from '../transcript/markdown.tsx'
import { Shimmer } from '../transcript/motion.tsx'
import { useRowOnScreen } from '../transcript/Window.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { askToFix, takesMessages, threadHost, type UiAction } from './host.ts'
import { UiContext, type UiRenderContext } from './render/context.tsx'
import { Flow } from './render/flow.tsx'
import './render/index.ts'
import { Sheet } from './render/surface.tsx'
import { Available } from './render/width.tsx'
import { useBlockReplies } from './replies.ts'
import { acquireUiSession, attachUiView, createUiSession, releaseUiSession, reportUiDraw, warmUiSession } from './session.ts'

/** The width of the block laid out last, per transcript slot: live rows sit inside a 2 px horizontal inset while
 *  settled rows sit directly in the column, so guessing by slot avoids a second full render on settle. */
const lastWidth: Record<'live' | 'settled', number | null> = { live: null, settled: null }
const FALLBACK_WIDTH = 680

function guessWidth(slot: 'live' | 'settled'): number {
  if (lastWidth[slot] !== null) return lastWidth[slot]!
  if (slot === 'settled' && lastWidth.live !== null) return lastWidth.live + 4
  if (slot === 'live' && lastWidth.settled !== null) return Math.max(120, lastWidth.settled - 4)
  return FALLBACK_WIDTH
}

/** Who to tell when a block's code acted, by block. The session outlives the row (and the host object it was made with). */
type Acted = (kind: UiHostAction['kind']) => void
const actListeners = new Map<string, Set<Acted>>()
const tellActed = (key: string, kind: UiHostAction['kind']) => { for (const listener of actListeners.get(key) ?? []) listener(kind) }
function listenActed(key: string, listener: Acted) {
  const set = actListeners.get(key) ?? new Set()
  actListeners.set(key, set.add(listener))
  return () => { set.delete(listener); if (!set.size) actListeners.delete(key) }
}

/** The reader's own widget state (open step, tab, disclosure), kept as long as the block's session is. */
const keptBySession = new WeakMap<UiBlockSession, Map<string, unknown>>()
function keptOf(session: UiBlockSession) {
  let kept = keptBySession.get(session)
  if (!kept) keptBySession.set(session, (kept = new Map()))
  return kept
}

/** Where a block is: its measured width (a good guess before the first layout) and what its host reads when the block asks. */
export function useBlockPlace(slot: 'live' | 'settled' = 'settled') {
  const t = useTheme()
  const pane = usePaneAccess()
  const renderer = useGpuixRequired()
  const ref = useRef<PublicInstance | null>(null)
  const [width, setWidth] = useState(() => guessWidth(slot))
  useLayoutEffect(() => {
    const id = ref.current?.id
    if (id == null) return
    const take = (next: number | undefined) => {
      if (!next || next <= 0) return
      lastWidth[slot] = next
      setWidth(current => (Math.abs(current - next) < 0.5 ? current : next))
    }
    take(renderer.getElementBounds?.(id)?.width)
    return observeElementBounds(renderer, id, event => take(event.rect?.width))
  }, [renderer, slot])
  // The host reads the latest pane, width and theme when the block asks, not the first ones.
  const live = useRef({ paneId: pane.id, width, dark: t.variant === 'dark' })
  live.current = { paneId: pane.id, width, dark: t.variant === 'dark' }
  return { ref, width, live }
}

/** A block's session while its row is mounted. Timers stop offscreen, in a hidden window and in an inactive pane. */
export function useBlockSession(
  source: string,
  complete: boolean,
  hold: () => UiBlockSession,
  drop: (session: UiBlockSession) => void,
  deps: readonly unknown[],
  peek?: () => UiBlockSession | null,
) {
  // Reuse an already-warm session on mount (settle handoff, scroll-back) so the block renders on the first frame instead of flashing empty.
  const [session, setSession] = useState<UiBlockSession | null>(() => peek?.() ?? null)
  useEffect(() => {
    const held = hold()
    setSession(prev => (prev === held ? prev : held))
    return () => drop(held)
  }, deps)
  useEffect(() => { session?.update(source, complete) }, [session, source, complete])
  const loop = useLoopRunning(!!session)
  const running = useRowOnScreen() && loop.running
  useEffect(() => { session?.setVisible(running) }, [session, running])
  return { session, ref: loop.ref }
}

/** The block in the transcript. `messageKey` (`uiMessageKey`) and `fence` name it: the live row and the settled answer share
 *  one session (a slider moved while the reply streamed keeps its value after it settles), and a reply says where it came
 *  from. `complete`: the fence closed; `settled`: the whole message arrived. */
export const UiBlock = memo(function UiBlock({ source, complete, settled, messageKey, fence, threadId }: { source: string; complete: boolean; settled: boolean; messageKey: string; fence: number; threadId: string | null }) {
  const { ref, width, live } = useBlockPlace(settled ? 'settled' : 'live')
  const cacheKey = uiBlockKey(messageKey, fence)
  const from = useMemo<ReplySource>(() => ({ message_id: messageKey, fence }), [messageKey, fence])
  const replies = useBlockReplies(threadId, from)
  const canReply = useApp(s => takesMessages(s.open.thread?.id === threadId ? s.open.thread : s.threads.find(thread => thread.id === threadId)))
  const host = useMemo<Omit<UiHost, 'act'> & { act(action: UiAction): void }>(() => {
    const environment = () => ({ dark: live.current.dark, reducedMotion: REDUCED_MOTION, width: live.current.width })
    if (!threadId) return { environment, act() {} }
    return { environment, act: action => { threadHost({ paneId: live.current.paneId, threadId, source: from, environment }).act(action); tellActed(cacheKey, action.kind) } }
  }, [threadId, from, cacheKey])
  const { session, ref: loop } = useBlockSession(
    source,
    complete,
    () => acquireUiSession(cacheKey, () => createUiSession(host)),
    held => releaseUiSession(cacheKey, held),
    [cacheKey, host],
    () => warmUiSession(cacheKey),
  )
  const acted = useMemo(() => (listener: Acted) => listenActed(cacheKey, listener), [cacheKey])
  const sourceRef = useRef(source)
  sourceRef.current = source
  const readSource = useCallback(() => sourceRef.current, [])
  const onFix = useCallback((failure: { message: string; detail?: string }) => {
    if (threadId) askToFix(threadId, { source: from, code: sourceRef.current, ...failure })
  }, [threadId, from])
  const setNode = useCallback((node: PublicInstance | null) => { ref.current = node; loop.current = node }, [ref, loop])
  return <div ref={setNode} testId="ui-block" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {session && <UiBlockView session={session} width={width} source={readSource} threadId={threadId} interactive={!!threadId} act={host.act} onActed={acted} streaming={!complete} replies={replies} canReply={canReply}
      {...(threadId && settled && canReply ? { onFix } : {})} />}
  </div>
})

/** A session drawn: the gallery uses it directly with fixture sessions. `streaming`: the fence is still being written. */
export const UiBlockView = memo(function UiBlockView({ session, width, source, threadId, interactive = true, act, onActed, streaming = false, replies, canReply = true, onFix, outcomeBelow = false, picture }: {
  session: UiBlockSession; width: number; source?: string | (() => string); threadId: string | null; interactive?: boolean; act?: (action: UiAction) => void; onActed?: (listener: Acted) => () => void; streaming?: boolean
  /** What the conversation says about the block; undefined where there is none (the gallery). */
  replies?: UiBlockReplies | null; canReply?: boolean
  onFix?: (failure: { message: string; detail?: string }) => void
  /** Something under the block already says how it was answered. */
  outcomeBelow?: boolean
  /** A fixture's picture as a file (the galleries, which have no thread to read one through). */
  picture?: (src: string) => string | null
}) {
  const subscribe = useCallback((listener: () => void) => session.subscribe(listener), [session])
  const snapshot = useCallback(() => session.state(), [session])
  const state = useSyncExternalStore(subscribe, snapshot)
  useEffect(() => attachUiView(session), [session])
  useEffect(() => (state.revision ? reportUiDraw(session, state.revision) : undefined), [session, state.revision])
  const latest = useRef({ source, act, width })
  latest.current = { source, act, width }
  // `width` (read via `useAvailable`), `act` and `source` are forwarded through `latest` so they never invalidate
  // `UiContext` and re-render every consumer inside the block.
  const context = useMemo<UiRenderContext>(() => ({
    dispatch: (handler: string, args: UiJson[]) => session.dispatch(handler, args),
    act: action => latest.current.act?.(action),
    threadId,
    get width() { return latest.current.width },
    interactive,
    kept: keptOf(session),
    ...(onActed ? { onActed } : {}),
    canReply,
    source: () => { const s = latest.current.source; return typeof s === 'function' ? s() : s ?? '' },
    ...(replies !== undefined ? { replies } : {}),
    ...(picture ? { picture } : {}),
  }), [session, threadId, interactive, onActed, replies, canReply, picture])
  // A part fades in only when this row watched it being written: not one already here when the row mounted (a settled reply, a
  // scroll back), and not one the reader's own click brings up after the block was whole.
  const watched = useRef(streaming)
  if (streaming) watched.current = true
  const before = useRef<string | null>(null)
  const arriving = watched.current && before.current !== null && before.current !== 'ready'
  useEffect(() => { before.current = state.status }, [state.status, state.revision])
  const empty = !state.nodes.length
  const waiting = useAfter(streaming && empty, WAIT_MS)
  if (state.status === 'failed') {
    const rawSource = typeof source === 'function' ? source() : source ?? ''
    return <FailedBlock source={rawSource} message={state.error?.message ?? 'This interface could not be drawn'} {...(state.error?.detail ? { detail: state.error.detail } : {})} asked={!!replies?.fixAsked} {...(onFix ? { onFix } : {})} />
  }
  if (empty) return waiting ? <Waiting /> : null
  const answer = outcomeBelow ? null : unshownAnswer(state.nodes, replies)
  return <UiContext.Provider value={context}>
    <Available width={width}>
      <div testId="ui-block-body" data-status={state.status} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingTop: 4, paddingBottom: 6 }}>
        {uiOpensWithTitle(state.nodes) ? <Sheet testId="ui-block-sheet"><Flow nodes={state.nodes} arriving={arriving} /></Sheet> : <Flow nodes={state.nodes} arriving={arriving} />}
        {answer && <Answered label={answer.label} />}
      </div>
    </Available>
  </UiContext.Provider>
})

/** A block's script arrives before anything it draws. Under this it is no wait; past it one quiet line holds the place, no
 *  taller than the first part that will take it, so the reply only ever grows. */
const WAIT_MS = 500
function Waiting() {
  const t = useTheme()
  return <div testId="ui-block-waiting" style={{ display: 'flex', flexDirection: 'row' }}><Shimmer text="Preparing a view" color={t.textSecondary} size={13} lineHeight={20} /></div>
}

/** An answer no `Choice` of the block shows (a button that replied): one quiet line under it. */
function Answered({ label }: { label: string }) {
  const t = useTheme()
  return <div testId="ui-block-answered" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0, marginTop: 10 }}>
    <svg source={T.check} style={{ width: 14, height: 14, flexShrink: 0, color: t.textSecondary }} />
    <Label color={t.textSecondary} size={13} truncate style={{ flexShrink: 1, minWidth: 0 }}>{`Answered: ${label}`}</Label>
  </div>
}

/** A block that cannot run: its source as code, a one-line note under it, one button that asks the agent to correct it, and
 *  the technical text behind Show details. */
function FailedBlock({ source, message, detail, asked, onFix }: { source: string; message: string; detail?: string; asked: boolean; onFix?: (failure: { message: string; detail?: string }) => void }) {
  const t = useTheme()
  const details = useDetails(detail, 'ui-block-failed')
  const part = useMemo(() => ({ kind: 'code' as const, text: source, language: 'ui', key: 'ui' }), [source])
  return <div testId="ui-block-failed" style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <CodeHeader part={part} expanded={false} wrap={true} onWrap={() => {}} />
      <CodeChunk text={source || ' '} language="tsx" wrap={true} first={false} last={true} />
    </div>
    <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <Label color={t.textSecondary} size={12} style={{ whiteSpace: 'normal', flexShrink: 1 }}>{message}</Label>
      {asked ? <div testId="ui-block-fix-asked" style={{ display: 'flex' }}><Label color={t.textTertiary} size={12}>Asked to fix</Label></div>
        : onFix && <Button size="sm" testId="ui-block-fix" onClick={() => onFix({ message, ...(detail ? { detail } : {}) })}>Ask to fix</Button>}
      {details.toggle}
    </div>
    {details.box}
  </div>
}
