// A ```ui fence in a reply, drawn natively (design: docs/design/intelligent-ui.md, kept outside the repository).
//
//   UiBlock                    one fence: owns the session (from the bounded cache), feeds it the fence text as it
//   │                          streams, pauses it offscreen, implements UiHost with the thread's real paths
//   └─ UiBlockView             a session's state: the tree in a UiContext, or the source with a note when it failed
//      └─ UiNodeView (memo)    one node → its kit renderer (`render/`)
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { UiBlockSession, UiHost, UiHostAction, UiJson } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { useDetails } from '../kit/Problem.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { usePaneAccess } from '../state.ts'
import { CodeChunk, CodeHeader } from '../transcript/markdown.tsx'
import { useBoxWidth } from '../usage/useBoxWidth.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { threadHost } from './host.ts'
import { UiContext, type UiRenderContext } from './render/context.tsx'
import { UiChildren } from './render/index.ts'
import { acquireUiSession, createUiSession, releaseUiSession } from './session.ts'

export const UI_BLOCK_GAP = 12

/** The block in the transcript: `cacheKey` is `<message id>:<fence index>`, so the live row and the settled answer share
 *  one session (a slider moved while the reply streamed keeps its value after it settles). */
export const UiBlock = memo(function UiBlock({ source, complete, cacheKey, threadId }: { source: string; complete: boolean; cacheKey: string; threadId: string | null }) {
  const t = useTheme()
  const pane = usePaneAccess()
  const [ref, width] = useBoxWidth()
  // The host reads the latest pane, width and theme when the block asks, not the first ones.
  const live = useRef({ paneId: pane.id, width, dark: t.variant === 'dark' })
  live.current = { paneId: pane.id, width, dark: t.variant === 'dark' }
  const host = useMemo<UiHost>(() => {
    const environment = () => ({ dark: live.current.dark, reducedMotion: REDUCED_MOTION, width: live.current.width })
    if (!threadId) return { environment, act() {} }
    return { environment, act: action => threadHost({ paneId: live.current.paneId, threadId, environment }).act(action) }
  }, [threadId])
  const [session, setSession] = useState<UiBlockSession | null>(null)
  useEffect(() => {
    const held = acquireUiSession(cacheKey, () => createUiSession(host))
    setSession(held)
    return () => releaseUiSession(cacheKey, held)
  }, [cacheKey, host])
  useEffect(() => { session?.update(source, complete) }, [session, source, complete])
  // Timers stop offscreen, in a hidden window and in an inactive pane.
  const loop = useLoopRunning(!!session)
  useEffect(() => { session?.setVisible(loop.running) }, [session, loop.running])
  return <div ref={node => { ref.current = node; loop.ref.current = node }} testId="ui-block" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {session && <UiBlockView session={session} width={width} source={source} threadId={threadId} interactive={!!threadId} act={host.act} />}
  </div>
})

/** A session drawn: the gallery uses it directly with fixture sessions. */
export function UiBlockView({ session, width, source, threadId, interactive = true, act }: { session: UiBlockSession; width: number; source?: string; threadId: string | null; interactive?: boolean; act?: (action: UiHostAction) => void }) {
  const state = useSyncExternalStore(session.subscribe.bind(session), session.state.bind(session))
  const context = useMemo<UiRenderContext>(() => ({
    dispatch: (handler: string, args: UiJson[]) => session.dispatch(handler, args),
    act: act ?? (() => {}),
    threadId,
    width,
    interactive,
  }), [session, threadId, width, interactive, act])
  if (state.status === 'failed') return <FailedBlock source={source ?? ''} message={state.error?.message ?? 'This interface could not be drawn'} {...(state.error?.detail ? { detail: state.error.detail } : {})} />
  return <UiContext.Provider value={context}>
    <div testId="ui-block-body" data-status={state.status} style={{ display: 'flex', flexDirection: 'column', gap: UI_BLOCK_GAP, minWidth: 0 }}>
      <UiChildren nodes={state.nodes} />
    </div>
  </UiContext.Provider>
}

/** A block that cannot run: its source as code, a one-line note under it and the technical text behind Show details. */
function FailedBlock({ source, message, detail }: { source: string; message: string; detail?: string }) {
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
      {details.toggle}
    </div>
    {details.box}
  </div>
}
