// What the agent does on a screen, and the one button that takes the mouse from it or gives it back. It floats at the bottom of the
// tab, over the picture where that reaches so far, and is dark in both themes: it belongs to the screen, not to the app around it.
//
// A web view lies over everything the app draws on macOS and Windows, so the pill is cut out of it, as a notice is (`WebCover`). The
// cut ends at the pill's edge, and the page draws the shadow around it.
import { useEffect, useLayoutEffect, useState } from 'react'
import { callInFlight, screenAction } from '../../../../packages/kybern-client/src/workRun.ts'
import type { Thread, ToolCall } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { WebCover } from '../native/WebCover.tsx'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { useNav } from '../nav/store.ts'
import { isPrimaryChord, keyCaps } from '../platform/keys.ts'
import { useApp } from '../state.ts'
import { THEMES } from '../theme.ts'
import { Label, ProviderMark, ThemeScope } from '../ui.tsx'
import { controlAction, type Rect, type RemoteScreen, type Size } from './model.ts'
import { getRemote, handBack, takeControl, useRemote } from './store.ts'

const HEIGHT = 46, RADIUS = 14, INSET = 5, GAP = 16
/** One width for every line, so that nothing moves when the words change. The agent of another thread has its title before them. */
const WIDTH = 440, WIDTH_OTHER = 560
const LINE = { minWidth: 0, flexShrink: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } as const
const KEYS = ['⌘', '.'] as const
/** Between two calls the last line stays for a moment: "Working" in between would only flicker. */
const IDLE_AFTER = 1000

/** Take the screen from the agent and type on it, or give it back. */
export function toggleControl(id: string) {
  const remote = getRemote(), screen = remote.desktops[id], action = screen && controlAction(screen)
  if (action === 'hand-back') handBack(id)
  else if (action === 'take') { takeControl(id); remote.pictures[id]?.stream?.focus() }
  return !!action
}

/** What the agent does now. An agent of another thread comes with that thread's title, which is who it is. */
function useLine(thread: Thread, agent: NonNullable<RemoteScreen['agent']>, mine: boolean): { title: string | null; doing: string | null } {
  const other = agent.thread && agent.thread !== thread.id ? agent.thread : null
  const words = (call: ToolCall) => screenAction(call, mine)
  const listed = useApp((s) => (other ? s.threads.find((one) => one.id === other)?.title : null))
  // An agent that a thread started isn't among the threads.
  const child = useNav((s) => (other ? s.children[other]?.title : null))
  const title = other ? listed || child || agent.name : null
  const here = useApp((s) => (!other && s.selectedId === thread.id ? callInFlight(s.open.blocks, words) : null))
  const doing = other ? agent.call ? words(agent.call) : null : here
  const [line, setLine] = useState(doing)
  useEffect(() => {
    if (doing) return setLine(doing)
    const timer = setTimeout(() => setLine(null), IDLE_AFTER)
    return () => clearTimeout(timer)
  }, [doing])
  // The one before it may have been another agent's.
  useEffect(() => setLine(null), [agent.thread])
  return { title, doing: doing ?? line ?? (other ? null : 'Working') }
}

export function ControlPill({ id, thread, screen, room, picture }: { id: string; thread: Thread; screen: RemoteScreen; room: Size; picture: Rect }) {
  const action = controlAction(screen)
  useEffect(() => action ? addWindowKeyHandler((event) => isPrimaryChord(event.modifiers) && event.key === '.' && toggleControl(id)) : undefined, [id, !action])
  return action && screen.agent ? <Pill id={id} thread={thread} agent={screen.agent} mine={action === 'hand-back'} room={room} picture={picture} /> : null
}

function Pill({ id, thread, agent, mine, room, picture }: { id: string; thread: Thread; agent: NonNullable<RemoteScreen['agent']>; mine: boolean; room: Size; picture: Rect }) {
  const t = THEMES.dark, { title, doing } = useLine(thread, agent, mine)
  const stream = useRemote().pictures[id]?.stream
  const width = Math.min(title ? WIDTH_OTHER : WIDTH, Math.round(room.width) - 2 * GAP), left = Math.round((room.width - width) / 2), top = Math.round(room.height) - GAP - HEIGHT
  const x = left - picture.x, y = top - picture.y
  useLayoutEffect(() => { stream?.shade({ x, y, width, height: HEIGHT, radius: RADIUS }) }, [stream, x, y, width])
  useEffect(() => () => stream?.shade(null), [stream])
  return <ThemeScope theme={t}>
    <div style={{ position: 'absolute', left, top, width, height: HEIGHT, display: 'flex' }}>
      <WebCover stack="floating" radius={RADIUS}>
        <div testId="control-pill" style={{ display: 'flex', alignItems: 'center', gap: 10, width, height: HEIGHT, paddingLeft: 15, paddingRight: INSET - 1, borderRadius: RADIUS, backgroundColor: '#1c1c1e', borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.1)', boxShadow: { offsetX: 0, offsetY: 8, blurRadius: 24, spreadRadius: -4, color: 'rgba(0, 0, 0, 0.36)' }, cursor: 'default' }}>
          <ProviderMark kind={agent.provider} size={16} />
          <div testId="control-line" style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 8 }}>
            {title && <Label color={t.text} size={14} lineHeight={20} style={{ ...LINE, maxWidth: doing ? '60%' : '100%', flexShrink: 0 }}>{title}</Label>}
            {doing && <Label color={title ? t.textSecondary : t.text} size={14} lineHeight={20} style={LINE}>{doing}</Label>}
          </div>
          <Button testId={mine ? 'remote-hand-back' : 'remote-take-control'} size="lg" label={mine ? 'Hand back' : 'Take over'} onClick={() => toggleControl(id)} style={{ borderRadius: RADIUS - INSET, paddingRight: 8 }} trailing={<Keys />}>{mine ? 'Hand back' : 'Take over'}</Button>
        </div>
      </WebCover>
    </div>
  </ThemeScope>
}

function Keys() {
  const t = THEMES.dark
  return <div style={{ display: 'flex', gap: 3, marginLeft: 4, pointerEvents: 'none' }}>{keyCaps(KEYS).map((key) => <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 20, minWidth: 20, paddingLeft: 5, paddingRight: 5, borderRadius: 5, backgroundColor: 'rgba(255, 255, 255, 0.08)' }}><Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>{key}</Label></div>)}</div>
}
