// Where a thread runs, drawn from the one answer (`threadPlace`): a sandbox shows its service and never the machine that keeps
// it, a thread on another machine shows that machine, and a thread here shows nothing. The sidebar's second line says it in
// words, the title bar's pill and the composer footer's line too. With one machine nothing names a machine.
import { placeMachine, placeWords, threadPlace, type ThreadPlace } from '../../../../packages/kybern-client/src/threadPlace.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { lighter } from '../kit/menuRow.tsx'
import { osLabels } from '../platform/os.ts'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import { Tip } from '../nav/overlay.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { SandboxPill, ThreadSandbox } from '../sandboxes/ThreadSandbox.tsx'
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

/** A sidebar row's second line: "on fedora", "on this Mac", "on instabox" for a sandbox. A sandbox kept by an offline machine says
 *  which, the one place that machine matters. `lead`: it starts the line, its icon in the logo's column and its words under the title.
 *  `bare` leaves the "on" out, for the one list. */
export function PlaceText({ thread, testId, lead = false, bare = false }: { thread: Placed; testId?: string; lead?: boolean; bare?: boolean }) {
  const t = useTheme()
  // A renamed machine is named anew.
  useMachines()
  const place = placeOf(thread)
  const service = place.kind === 'sandbox' ? place.service : null
  const words = service && thread.offline && thread.machineId ? `${machineName(thread.machineId)} is offline`
    : bare ? service ? placeWords(place, machineName) : place.kind === 'machine' ? machineName(place.machineId) : process.platform === 'darwin' ? 'This Mac' : 'This PC'
    : service ? `on ${placeWords(place, machineName)}` : placeWords(place, machineName) ?? osLabels().onThisComputer
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: lead ? 8 : 5, flexGrow: 1, flexShrink: 1, minWidth: 0, pointerEvents: 'none' }}>
      <div style={{ display: 'flex', justifyContent: 'center', width: lead ? 16 : 12, flexShrink: 0 }}>{service ? <div style={{ display: 'flex', flexShrink: 0, opacity: 0.75 }}><ServiceTile service={service} size={12} /></div> : <Icon source={lighter(N.laptop)} size={12} color={t.iconTertiary} />}</div>
      <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{words}</Label>
    </div>
  )
}

/** The title bar's and the chat tab's pill. */
export function PlacePill({ thread, sandboxTestId = 'header-sandbox', machineTestId = 'header-machine' }: { thread: Placed; sandboxTestId?: string; machineTestId?: string }) {
  const place = placeOf(thread)
  const machineId = useOtherMachine(placeMachine(place))
  if (place.kind === 'sandbox') return <SandboxPill thread={thread as Thread} testId={sandboxTestId} />
  return machineId ? <MachinePill machineId={machineId} testId={machineTestId} /> : null
}

/** The thread composer's footer: a sandbox and its state. A machine is named once, in the title bar. */
export function PlaceLine({ thread }: { thread: Placed }) {
  return placeOf(thread).kind === 'sandbox' ? <ThreadSandbox thread={thread as Thread} testId="composer-sandbox" /> : null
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
