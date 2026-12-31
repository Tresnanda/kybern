// A sandbox's desktop as a tab of its thread. The picture has the whole tab; the control button is on the strip above
// (`nav/TitleBar.tsx`), so it never covers anything and the picture keeps its place when control changes hands.
import { sandboxClosed } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { useEffect } from 'react'
import { ProblemState } from '../kit/Problem.tsx'
import { N } from '../nav/glyphs.ts'
import { useTheme } from '../ui.tsx'
import { REMOTE_ICONS } from './icons.ts'
import { wantedSize } from './model.ts'
import { RemotePicture, ScreenState, useRoom } from './Screen.tsx'
import { desktopId, reconnect, resizeScreen, useScreen, wake } from './store.ts'

/** A tab that is dragged wider asks for one new resolution, once it holds still. */
const RESIZE_MS = 250

export function DesktopPane({ thread }: { thread: Thread }) {
  const t = useTheme()
  const id = desktopId(thread)
  const screen = useScreen(id)
  const [ref, room] = useRoom()
  const name = thread.sandbox?.name || 'the sandbox'
  const wanted = room && screen?.phase === 'live' ? wantedSize(room, screen) : null
  const width = wanted?.width, height = wanted?.height, fits = wanted?.width === screen?.size.width && wanted?.height === screen?.size.height
  useEffect(() => {
    if (!id || !width || !height || fits) return
    const timer = setTimeout(() => resizeScreen(id, { width, height }), RESIZE_MS)
    return () => clearTimeout(timer)
  }, [id, width, height, fits])
  if (!id || !screen) return null
  const shown = screen.phase !== 'off' && screen.phase !== 'starting' && screen.phase !== 'connecting'
  return <div ref={ref} testId="desktop-pane" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, position: 'relative', overflow: 'hidden', borderBottomRightRadius: 12, backgroundColor: t.content }}>
    {screen.phase === 'off' && <ScreenState testId="desktop-asleep" icon={N.moon} title={sandboxClosed({ stage: 'asleep' })!.title} body={screen.price ? `It costs ${screen.price} while it’s awake.` : undefined} action={{ label: 'Wake', onClick: () => wake(id) }} />}
    {screen.phase === 'starting' && <ScreenState testId="desktop-waking" icon={N.moon} title="Waking the sandbox" busy />}
    {screen.phase === 'connecting' && <ScreenState testId="desktop-connecting" icon={REMOTE_ICONS.desktop} title="Connecting" busy />}
    {shown && room && <RemotePicture id={id} screen={screen} name={`Desktop of ${name}`} room={room} />}
    {screen.phase === 'reconnecting' && <ScreenState testId="desktop-reconnecting" icon={REMOTE_ICONS.desktop} title="Reconnecting" busy />}
    {screen.phase === 'lost' && <ProblemState testId="desktop-lost" tone="neutral" icon="offline" title={`${name} can’t be reached`} body="Check your connection. Kybern keeps trying." primary={{ label: 'Try again', onClick: () => reconnect(id) }} detail={screen.detail} />}
  </div>
}
