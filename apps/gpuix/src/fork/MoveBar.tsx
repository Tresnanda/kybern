// The strip that takes the composer's place on a thread that is moving to another machine or already moved (design
// §7.2): "Moving to satyamas…" while the lease is held, "This thread continues on satyamas · Open" afterwards. A move
// whose answer never came back offers "Keep here", which asks the other machine and gives the thread back. While a move
// waits for the turn or the machine (`MoveWaiting`), the strip stands above the composer, which stays usable.
import { writeClipboardText } from '../platform/os.ts'
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { useState, type ReactNode } from 'react'
import { moveBanner } from '../../../../packages/kybern-client/src/continueOn.ts'
import { parseThreadLink } from '../../../../packages/kybern-client/src/forkMachine.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { machineName } from '../composer/outbox.ts'
import { machineHub } from '../machines/index.ts'
import { dismissMove, isDismissed, keepHere, moveAgain, useWaitingMove } from './waiting.ts'
import { Button } from '../kit/Button.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { Icon } from '../icons.tsx'
import { openThread } from '../nav/history.ts'
import { callThread } from '../state.ts'
import { toast } from '../shell/toasts.tsx'
import { toastProblem } from '../problems/toast.ts'
import { T } from '../transcript/glyphs.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'

export function MoveBar({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const banner = moveBanner(thread)
  const [busy, setBusy] = useState(false)
  if (!banner) return null
  const target = banner.open ? parseThreadLink(banner.open.href) : null
  const keep = async (force: boolean) => {
    setBusy(true)
    try {
      const result = await callThread(thread.id, 'threads.move_abandon', { thread_id: thread.id, force }, machineId)
      if (result.outcome === 'completed') toast.success(`${banner.machineName} already had the thread.`, { description: 'The move is done; this thread is read-only.' })
    } catch (e) {
      const view = describeProblem(e, { action: 'finish the move', machine: banner.machineName })
      toast.problem(view.title, {
        tone: 'warning', icon: 'alert',
        description: force ? view.body : 'Try again when the machine is online, or keep this thread anyway.',
        ...(force ? {} : { action: { label: 'Keep here anyway', onClick: () => void keep(true) } }),
        secondary: { label: 'Copy', onClick: () => { void writeClipboardText(view.detail).catch(() => {}) } },
      })
    } finally { setBusy(false) }
  }
  return <Strip testId="move-bar" moving={banner.state === 'departing' && !banner.uncertain} icon={banner.uncertain ? T.alert : T.check} text={banner.text}>
    {banner.uncertain && <Button variant="ghost" size="sm" testId="move-keep-here" busy={busy} onClick={() => void keep(false)}>Keep here</Button>}
    {target && <Button size="sm" testId="move-open" onClick={() => openThread(target.threadId, target.machineId)}>{banner.open!.label}</Button>}
  </Strip>
}

export function MoveWaiting({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const item = useWaitingMove(thread.id, machineId)
  const [busy, setBusy] = useState(false)
  const [seen, setSeen] = useState('')
  if (!item || thread.moved || seen === item.id || isDismissed(item)) return null
  const name = machineName(item.target)
  const act = async (run: typeof keepHere, action: string) => {
    setBusy(true)
    try { await run(thread.id, item, machineId) } catch (e) { toastProblem(e, { action }) } finally { setBusy(false) }
  }
  const failed = item.state === 'failed' || item.state === 'expired'
  const online = machineHub().set.connection(item.target)?.status === 'online'
  const running = thread.status === 'running' || thread.status === 'awaiting-approval'
  return <div style={{ display: 'flex', width: '100%', paddingBottom: 8 }}>
    {failed
      ? <Strip testId="move-failed" icon={T.alert} text={`Couldn’t move to ${name}`}>
        <Button variant="ghost" size="sm" testId="move-dismiss" disabled={busy} onClick={() => { dismissMove(item); setSeen(item.id) }}>Dismiss</Button>
        <Button size="sm" testId="move-again" busy={busy} onClick={() => void act(moveAgain, 'move the thread')}>Try again</Button>
      </Strip>
      : <Strip testId="move-waiting" moving text={!online ? `Moving to ${name} when it’s back online` : running ? `Moving to ${name} when this turn ends` : `Moving to ${name}…`} detail={running || !online ? 'A new message keeps it here' : undefined}>
        <Button variant="ghost" size="sm" testId="move-keep" busy={busy} onClick={() => void act(keepHere, 'keep the thread here')}>Keep here</Button>
      </Strip>}
  </div>
}

function Strip({ testId, moving = false, icon, text, detail, children }: { testId: string; moving?: boolean; icon?: string; text: string; detail?: string; children?: ReactNode }) {
  const t = useTheme()
  return <div testId={testId} role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
    {moving ? <div style={{ display: 'flex', width: 14, height: 14, flexShrink: 0 }}><MatrixLoader /></div> : icon && <Icon source={icon} size={14} color={muted(t)} />}
    <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexShrink: 1, minWidth: 0 }}>{text}</Label>
    {detail && <Label color={t.textSecondary} size={13} lineHeight={18} truncate style={{ flexShrink: 2, minWidth: 0 }}>{detail}</Label>}
    <div style={{ flexGrow: 1 }} />
    {children}
  </div>
}
