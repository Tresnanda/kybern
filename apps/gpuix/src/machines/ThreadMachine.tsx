// Where a thread runs, drawn from the one answer (`threadPlace`): a sandbox shows its service and never the machine that keeps
// it, a thread on another machine shows that machine, and a thread here shows nothing. The sidebar's badge is the glance, the
// title bar's pill and the composer footer's line the sentence. With one machine nothing names a machine.
import { placeMachine, threadPlace, type ThreadPlace } from '../../../../packages/kybern-client/src/threadPlace.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { muted, Tip } from '../nav/overlay.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { SandboxBadge, SandboxPill, ThreadSandbox } from '../sandboxes/ThreadSandbox.tsx'
import { glyphOfMachine, machineHub, useMachines } from './index.ts'

type Placed = Pick<Thread, 'id' | 'sandbox'> & { machineId?: string; offline?: boolean }

/** Where `thread` runs. `workspace` places a delegated agent that asked for a sandbox before its thread is known. */
export const placeOf = (thread: { sandbox?: Thread['sandbox']; machineId?: string | null } | null | undefined, workspace?: string | null): ThreadPlace =>
  threadPlace(thread ? { sandbox: thread.sandbox, machineId: thread.machineId, workspace } : { workspace }, machineHub().localMachineId)

export const machineName = (machineId: string): string => machineHub().set.displayName(machineId) ?? machineId

/** The machine to name, when there is more than one and it isn't this one. */
function useOtherMachine(machineId: string | undefined): string | undefined {
  const machines = useMachines()
  const row = machineId && machines.length > 1 ? machines.find((machine) => machine.machineId === machineId) : undefined
  return row && !row.isLocal ? machineId : undefined
}

/** A row's trailing mark: the service's logo or the machine's letter. A sandbox kept by an offline machine says which, the one
 *  place that machine matters. */
export function PlaceBadge({ thread, sandboxTestId, machineTestId }: { thread: Placed; sandboxTestId?: string; machineTestId?: string }) {
  const place = placeOf(thread)
  if (place.kind === 'sandbox') return <SandboxBadge thread={thread as Thread} testId={sandboxTestId} away={thread.offline && thread.machineId ? `${machineName(thread.machineId)} is offline` : undefined} />
  const machineId = placeMachine(place)
  return machineId ? <MachineBadge glyph={glyphOfMachine(machineId)} name={machineName(machineId)} testId={machineTestId} /> : null
}

/** The title bar's and the chat tab's pill. */
export function PlacePill({ thread, sandboxTestId = 'header-sandbox', machineTestId = 'header-machine' }: { thread: Placed; sandboxTestId?: string; machineTestId?: string }) {
  const place = placeOf(thread)
  const machineId = useOtherMachine(placeMachine(place))
  if (place.kind === 'sandbox') return <SandboxPill thread={thread as Thread} testId={sandboxTestId} />
  return machineId ? <MachinePill machineId={machineId} testId={machineTestId} /> : null
}

/** The thread composer's footer, read-only (a new thread has the picker instead). */
export function PlaceLine({ thread }: { thread: Placed }) {
  const place = placeOf(thread)
  const machineId = useOtherMachine(placeMachine(place))
  if (place.kind === 'sandbox') return <ThreadSandbox thread={thread as Thread} testId="composer-sandbox" />
  return machineId ? <ThreadMachine machineId={machineId} testId="composer-machine" /> : null
}

function ThreadMachine({ machineId, testId }: { machineId: string; testId?: string }) {
  const t = useTheme()
  const name = machineName(machineId)
  return (
    <div testId={testId} aria-label={`Runs on ${name}`} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0, paddingLeft: 4, paddingRight: 4 }}>
      <MachineBadge glyph={glyphOfMachine(machineId)} size={14} />
      <Label color={muted(t, 0.72)} size={12} lineHeight={16} truncate style={{ pointerEvents: 'none' }}>{`on ${name}`}</Label>
    </div>
  )
}

/** One compact pill (badge and name, the composer machine chip's pair) that sits with the title it qualifies. */
function MachinePill({ machineId, testId }: { machineId: string; testId?: string }) {
  const t = useTheme()
  const name = machineName(machineId)
  return (
    <Tip label={`Runs on ${name}`} side="bottom">
      <div testId={testId} aria-label={`Runs on ${name}`} style={{ display: 'flex', alignItems: 'center', gap: 5, height: 20, paddingLeft: 3, paddingRight: 7, borderRadius: 10, flexShrink: 0, backgroundColor: ink(t, 0.06) }}>
        <MachineBadge glyph={glyphOfMachine(machineId)} size={14} />
        <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} style={{ pointerEvents: 'none', whiteSpace: 'nowrap' }}>{name}</Label>
      </div>
    </Tip>
  )
}
