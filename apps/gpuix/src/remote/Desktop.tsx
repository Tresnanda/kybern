// A sandbox's desktop as a tab of a thread: of the thread's own sandbox, or of another of its project. The picture has the whole
// tab, and what an agent does on it floats at the bottom (`ControlPill.tsx`).
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { sandboxClosed } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { useEffect } from 'react'
import { tabKey } from '../tabs/model.ts'
import { ProblemState } from '../kit/Problem.tsx'
import { N } from '../nav/glyphs.ts'
import { webHost } from '../native/webview.ts'
import { WEB_VIEW_MISSING } from '../native/webview-support.ts'
import { problemProps } from '../problems/props.ts'
import { useTheme } from '../ui.tsx'
import { ControlPill } from './ControlPill.tsx'
import { useDesktop } from './desktops.ts'
import { REMOTE_SCREENS } from './flag.ts'
import { REMOTE_ICONS } from './icons.ts'
import { pictureRect, wantedSize } from './model.ts'
import { ownDesktop, useDesktops } from './projectDesktops.ts'
import { RemotePicture, ScreenState, useRoom } from './Screen.tsx'
import { reconnect, resizeScreen, useScreen, wake } from './store.ts'

/** A tab that is dragged wider asks for one new resolution, once it holds still. */
const RESIZE_MS = 250
/** The sandbox can't have a desktop now, and what helps is in its thread. */
const CLOSED = new Set(['saving', 'deleted', 'failed'])

/** `box`: the sandbox, unless it is the thread's own. */
export function DesktopPane({ thread, box }: { thread: Thread; box?: string }) {
  const t = useTheme()
  const { desktops, ready } = useDesktops(box ? thread : null)
  const target = box ? desktops.find((one) => one.box === box) ?? null : ownDesktop(thread)
  const id = useDesktop(target, thread.id, tabKey({ kind: 'desktop', box }))
  const screen = useScreen(id)
  const [ref, room] = useRoom()
  const name = target?.name ?? 'the sandbox'
  const wanted = room && screen?.phase === 'live' ? wantedSize(room, screen) : null
  const width = wanted?.width, height = wanted?.height, fits = wanted?.width === screen?.size.width && wanted?.height === screen?.size.height
  useEffect(() => {
    if (!id || !width || !height || fits) return
    const timer = setTimeout(() => resizeScreen(id, { width, height }), RESIZE_MS)
    return () => clearTimeout(timer)
  }, [id, width, height, fits])
  // One that isn't listed any more is gone.
  const stage = target?.stage ?? (box && ready ? 'deleted' : undefined)
  const closed = stage && CLOSED.has(stage) ? sandboxClosed({ stage }) : null
  const phase = closed ? null : screen?.phase
  const shown = phase === 'live' || phase === 'reconnecting' || phase === 'lost'
  return <div ref={ref} testId="desktop-pane" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, position: 'relative', overflow: 'hidden', borderBottomRightRadius: 12, backgroundColor: t.content }}>
    {closed && <ScreenState testId="desktop-closed" icon={N.moon} title={closed.title} body={box ? undefined : closed.detail} />}
    {box && !target && !ready && <ScreenState testId="desktop-finding" icon={REMOTE_ICONS.desktop} title="Connecting" busy />}
    {phase === 'off' && <ScreenState testId="desktop-asleep" icon={N.moon} title={sandboxClosed({ stage: 'asleep' })!.title} body={screen?.price ? `It costs ${screen.price} while it’s awake.` : undefined} action={{ label: 'Wake', onClick: () => wake(id!) }} />}
    {phase === 'starting' && <ScreenState testId="desktop-waking" icon={N.moon} title="Waking the sandbox" busy />}
    {phase === 'connecting' && (webHost.available || REMOTE_SCREENS
      ? <ScreenState testId="desktop-connecting" icon={REMOTE_ICONS.desktop} title={screen?.first ? 'Getting the desktop ready' : 'Connecting'} body={screen?.first ? 'The first time takes about a minute.' : undefined} busy />
      : <ProblemState testId="desktop-no-view" tone="info" icon={REMOTE_ICONS.desktop} title="This computer can’t show the desktop yet" body={WEB_VIEW_MISSING} />)}
    {shown && room && id && screen && <RemotePicture id={id} screen={screen} name={`Desktop of ${name}`} room={room} />}
    {phase === 'live' && room && id && screen && <ControlPill id={id} thread={thread} screen={screen} room={room} picture={pictureRect(room, screen.size)} />}
    {phase === 'reconnecting' && <ScreenState testId="desktop-reconnecting" icon={REMOTE_ICONS.desktop} title="Reconnecting" busy />}
    {phase === 'lost' && <ProblemState testId="desktop-lost" tone="neutral" icon="offline" title={`${name} can’t be reached`} body="Check your connection. Kybern keeps trying." primary={{ label: 'Try again', onClick: () => reconnect(id!) }} detail={screen?.detail} />}
    {phase === 'failed' && <ProblemState {...problemProps(describeProblem(screen!.error, { action: 'show the desktop' }), { retry: () => reconnect(id!), projectId: thread.project_id }, 'desktop-failed')} />}
  </div>
}
