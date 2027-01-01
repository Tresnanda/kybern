// A remote screen in the room it is given: the picture, the pointer over it and, while there is no live picture, what stands in
// its place. Nothing lies on the picture but the pointer, and on a desktop the pill with what the agent does (`ControlPill.tsx`).
//
// The pointer is drawn here and not in the picture, which is a third of a second old when the sandbox is far away. While an agent
// has the mouse its pointer carries the agent's mark, so it can't be taken for one's own. A stream's web view draws both itself.
import { useEffect, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { Button } from '../kit/Button.tsx'
import { Empty, EmptyHeader, EmptyMedia } from '../kit/Empty.tsx'
import { Tip } from '../nav/overlay.tsx'
import { observeElementBounds } from '../native/layout.ts'
import { Icon } from '../icons.tsx'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { alpha } from '../transcript/kit.tsx'
import { useControls } from '../kit/controls.ts'
import { controlAction, pictureRect, takesInput, type RemoteScreen, type Size } from './model.ts'
import { REMOTE_ICONS } from './icons.ts'
import { handBack, takeControl, toggleSound, useRemote, useScreen } from './store.ts'

/** The size of the element that gets `ref`, once it is laid out. */
export function useRoom(): [(node: PublicInstance | null) => void, Size | null] {
  const renderer = useGpuixRequired()
  const [node, setNode] = useState<PublicInstance | null>(null)
  const [room, setRoom] = useState<Size | null>(null)
  useEffect(() => node ? observeElementBounds(renderer, node.id, ({ rect }) => {
    if (rect) setRoom((was) => (was && was.width === rect.width && was.height === rect.height ? was : { width: rect.width, height: rect.height }))
  }) : undefined, [node, renderer])
  return [setNode, room]
}

/** The picture of a screen that is connected, or was: the last one stays, dimmed, while the connection is lost. */
export function RemotePicture({ id, screen, name, room, radius = 0, touch = false, watch = false }: { id: string; screen: RemoteScreen; /** What a screen reader calls it. */ name: string; room: Size; radius?: number; /** A phone: fingers, not a pointer. */ touch?: boolean; /** A click doesn't take it from an agent. */ watch?: boolean }) {
  const t = useTheme()
  const c = useControls()
  const Picture = useRemote().pictures[id]
  const live = screen.phase === 'live', stream = Picture?.stream
  const rect = pictureRect(room, screen.size)
  const take = () => { if (!watch && controlAction(screen) === 'take') takeControl(id) }
  return <div
    testId={`remote-picture-${id}`} role="image" aria-label={name} tabIndex={0}
    onMouseDown={stream ? undefined : take}
    onKeyDown={(event) => { if (event.key !== 'enter') return; stream?.focus(); if (!takesInput(screen)) take() }}
    style={{ position: 'absolute', left: rect.x, top: rect.y, width: rect.width, height: rect.height, borderRadius: radius, overflow: 'hidden', cursor: 'default', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } }}
  >
    <div style={{ display: 'flex', width: rect.width, height: rect.height, ...(stream ? {} : { pointerEvents: 'none' }) }}>{Picture && <Picture width={rect.width} height={rect.height} screen={screen.size} />}</div>
    {!live && <div style={{ position: 'absolute', left: 0, top: 0, width: rect.width, height: rect.height, backgroundColor: alpha(t.surface, 0.92), pointerEvents: 'none' }} />}
    {live && !stream && screen.pointer && (touch ? !screen.mine && screen.agent && <AgentTouch x={screen.pointer.x * (rect.width / screen.size.width)} y={screen.pointer.y * (rect.height / screen.size.height)} width={rect.width} provider={screen.agent.provider} /> : <RemotePointer x={screen.pointer.x * (rect.width / screen.size.width)} y={screen.pointer.y * (rect.height / screen.size.height)} agent={screen.mine ? undefined : screen.agent} />)}
  </div>
}

const ARROW = 'M3 2v15.4l4-3.6 2.7 5.9 2.7-1.2-2.7-5.8 5.3-.4z'
const arrow = (paint: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 22"><path d="${ARROW}" ${paint} stroke-linejoin="round"/></svg>`
const EDGE = arrow('fill="#000" stroke="#000" stroke-width="2.6"'), BODY = arrow('fill="#000"')

function RemotePointer({ x, y, agent }: { x: number; y: number; agent?: RemoteScreen['agent'] }) {
  const layer = { position: 'absolute', left: 0, top: 0, width: 20, height: 22 } as const
  return <div testId="remote-pointer" style={{ position: 'absolute', left: x - 3, top: y - 2, width: 20, height: 22, pointerEvents: 'none' }}>
    <svg source={EDGE} style={{ ...layer, color: '#ffffff' }} />
    <svg source={BODY} style={{ ...layer, color: '#101012' }} />
    {agent && <AgentMark provider={agent.provider} left={14} top={16} />}
  </div>
}

function AgentMark({ provider, left, top }: { provider: string; left: number; top: number }) {
  const t = useTheme()
  return <div style={{ position: 'absolute', left, top, width: 22, height: 22, borderRadius: 11, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: t.popover, borderWidth: 1, borderColor: 'rgba(16,16,18,0.28)', boxShadow: { offsetX: 0, offsetY: 1, blurRadius: 4, spreadRadius: 0, color: 'rgba(0,0,0,0.28)' } }}><ProviderMark kind={provider} size={13} /></div>
}

/** Where an agent touches a phone: a fingertip, clear enough to read what it presses, and the agent's mark beside it. */
function AgentTouch({ x, y, width, provider }: { x: number; y: number; /** The phone's: a small one gets a small fingertip. */ width: number; provider: string }) {
  const r = Math.round(Math.max(9, Math.min(17, width / 20)))
  // Near the right edge the mark goes to the left, where it isn't cut off.
  const mark = x + r + 16 > width ? -16 : 2 * r - 6
  return <div testId="remote-touch" style={{ position: 'absolute', left: x - r, top: y - r, width: 2 * r, height: 2 * r, borderRadius: r, backgroundColor: 'rgba(16,16,18,0.16)', borderWidth: 1.5, borderColor: 'rgba(16,16,18,0.45)', boxShadow: { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1.5, color: 'rgba(255,255,255,0.7)' }, pointerEvents: 'none' }}>
    <AgentMark provider={provider} left={mark} top={2 * r - 5} />
  </div>
}

/** A phone's one control, on the line above it: a phone fills its panel, and a pill would cover what is being tested. It takes the
 *  screen from the agent, or gives it back. Without an agent it isn't there. */
export function ControlButton({ id, size = 'sm' }: { id: string; size?: 'sm' | 'md' }) {
  const screen = useScreen(id)
  const action = screen && controlAction(screen)
  if (!action) return null
  return action === 'hand-back'
    ? <Button testId="remote-hand-back" variant="primary" size={size} onClick={() => handBack(id)}>Hand back</Button>
    : <Tip label={`${screen.agent!.name} is using it`} side="bottom"><div style={{ display: 'flex' }}><Button testId="remote-take-control" size={size} onClick={() => takeControl(id)}>Take control</Button></div></Tip>
}

/** Whether what plays there is heard, on the desktop's tab: shown only while something plays, as in a browser. */
export function SoundButton({ id }: { id: string }) {
  const sound = useScreen(id)?.sound
  const t = useTheme()
  if (!sound) return null
  const label = sound === 'on' ? 'Mute desktop' : 'Unmute desktop'
  return <Tip label={label} side="bottom"><div testId="remote-sound" role="button" aria-label={label} tabIndex={0} onClick={() => toggleSound(id)} onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') toggleSound(id) }}
    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, borderRadius: 5, flexShrink: 0, cursor: 'pointer', hover: { backgroundColor: ink(t, 0.1) }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 0 } }}>
    <Icon source={sound === 'on' ? REMOTE_ICONS.sound : REMOTE_ICONS.muted} size={14} color={t.textSecondary} />
  </div></Tip>
}

/** What stands in the middle while there is no picture: what it is, and the one thing to do. While that runs the loader takes the
 *  icon's place, so nothing moves. */
export function ScreenState({ icon, title, body, action, other, busy = false, testId }: { icon: string; title: string; body?: string; action?: { label: string; onClick: () => void }; /** A second way to the same. */ other?: { label: string; onClick: () => void } | undefined; busy?: boolean; testId: string }) {
  const t = useTheme()
  return <Empty testId={testId} style={{ gap: 16, padding: 24, position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}>
    <EmptyHeader play={false}>
      {busy ? <EmptyMedia variant="icon"><MatrixLoader alpha={0.8} /></EmptyMedia> : <EmptyMedia variant="icon" icon={icon} />}
      <Label color={t.text} size={15} lineHeight={22} weight={600} style={{ textAlign: 'center' }}>{title}</Label>
      {body && <Label color={t.textSecondary} size={13} lineHeight={20} style={{ textAlign: 'center', maxWidth: 360, marginTop: 4 }}>{body}</Label>}
    </EmptyHeader>
    {/* The room of the button stays while it is gone. */}
    <div style={{ display: 'flex', gap: 8, height: 28 }}>
      {other && !busy && <Button testId={`${testId}-other`} onClick={other.onClick}>{other.label}</Button>}
      {action && !busy && <Button testId={`${testId}-action`} variant="primary" onClick={action.onClick}>{action.label}</Button>}
    </div>
  </Empty>
}
