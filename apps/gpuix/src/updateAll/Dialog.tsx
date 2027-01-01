// "Update 3 machines?": the question before a run, after T3 Code's `UpdateEverythingDialog.tsx` (MIT). One row per machine: the
// Kybern it moves to, its agents, and the threads it finishes first. Machines left out stand behind a disclosure with their reason.
import { useState } from 'react'
import { AlertDialog, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { Disclosure } from '../kit/Dialog.tsx'
import { Label, useTheme } from '../ui.tsx'
import { agentName, consequences, count, type PlannedMachine, type Scope, type SkippedMachine } from './plan.ts'
import { closeUpdateAll, startUpdateAll, useUpdateAll, useUpdatePlan } from './store.ts'

const WIDTH = 560
/** The columns: a name, a version ("0.37.0-dev.12"), the agents, the count at the end. */
const COLUMN = { machine: 148, kybern: 108, running: 72, gap: 16 } as const
/** More machines than this scroll, so the buttons stay on screen. */
const LIST_MAX = 320

/** Mounted once (`App.tsx`); `openUpdateAll` opens it. */
export function UpdateAllDialog() {
  const scope = useUpdateAll((s) => s.dialog)
  // The words stay while the card leaves.
  const [shown, setShown] = useState<Scope>('everything')
  if (scope && scope !== shown) setShown(scope)
  return <AlertDialog open={scope !== null} onOpenChange={(open) => { if (!open) closeUpdateAll() }} width={WIDTH} testId="update-all-dialog"><Content scope={shown} /></AlertDialog>
}

function Content({ scope }: { scope: Scope }) {
  const plan = useUpdatePlan(scope)
  const checking = useUpdateAll((s) => !!s.checking.everything) && scope !== 'kybern'
  const t = useTheme()
  const n = plan.machines.length
  // Machines add their rows while this stands, so it says that it is still looking.
  const note = consequences(plan) ?? (checking && n ? 'Checking for more…' : null)
  const agents = plan.machines.some((machine) => machine.agents.length > 0)
  const title = n ? `Update ${count(n, 'machine')}?` : checking ? 'Checking for updates…' : plan.skipped.length ? 'Nothing to update' : 'Everything is up to date'
  return <>
    <AlertDialogHeader><AlertDialogTitle>{title}</AlertDialogTitle></AlertDialogHeader>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 4, minHeight: 0, flexShrink: 1 }}>
      {n > 0 && <div role="table" style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flexShrink: 1 }}>
        <Columns header cells={['Machine', 'Kybern', agents ? 'Agents' : '', '']} />
        <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, maxHeight: LIST_MAX, overflowY: 'scroll' }}>
          {plan.machines.map((machine, i) => <MachineRow key={machine.id} machine={machine} last={i === n - 1} lastToRestart={machine.hosted && !!machine.kybern && n > 1} />)}
        </div>
      </div>}
      {plan.skipped.length > 0 && <Skipped machines={plan.skipped} />}
    </div>
    <AlertDialogFooter>
      <div testId="update-all-note" style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{note && <Label color={t.textSecondary} size={13} lineHeight={18}>{note}</Label>}</div>
      <Button size="lg" testId="update-all-cancel" autoFocus onClick={closeUpdateAll}>Cancel</Button>
      <Button size="lg" variant="primary" testId="update-all-confirm" disabled={n === 0} onClick={() => { closeUpdateAll(); startUpdateAll(plan, scope) }}>Update</Button>
    </AlertDialogFooter>
  </>
}

function MachineRow({ machine, last, lastToRestart }: { machine: PlannedMachine; last: boolean; lastToRestart: boolean }) {
  const t = useTheme()
  const text = (value: string) => <Label color={t.text} size={13} lineHeight={18} truncate>{value}</Label>
  return <Columns testId={`update-all-row-${machine.id}`} last={last} cells={[
    text(machine.name),
    <div key="kybern" style={{ display: 'flex', flexDirection: 'column' }}>
      {machine.kybern && text(machine.kybern)}
      {lastToRestart && <Label color={t.textSecondary} size={12} lineHeight={16}>restarts last</Label>}
    </div>,
    <Label key="agents" color={t.text} size={13} lineHeight={18} style={{ flexShrink: 1, minWidth: 0 }}>{machine.agents.map((agent) => agentName(agent.kind)).join(', ')}</Label>,
    machine.threads > 0 ? <Label key="running" color={t.warning} size={13} lineHeight={18} style={{ whiteSpace: 'nowrap' }}>{`${machine.threads} running`}</Label> : '',
  ]} />
}

type Cell = React.ReactNode
function Columns({ cells, header = false, last = false, testId }: { cells: [Cell, Cell, Cell, Cell]; header?: boolean; last?: boolean; testId?: string }) {
  const t = useTheme()
  const c = useControls()
  const show = (cell: Cell) => (typeof cell === 'string' ? <Label color={t.textSecondary} size={12} lineHeight={16}>{cell}</Label> : cell)
  const widths = [{ width: COLUMN.machine, flexShrink: 0 }, { width: COLUMN.kybern, flexShrink: 0 }, { flexGrow: 1, flexShrink: 1, minWidth: 0 }, { width: COLUMN.running, flexShrink: 0, justifyContent: 'flex-end' }] as const
  return <div testId={testId} role="row" style={{ display: 'flex', alignItems: 'flex-start', gap: COLUMN.gap, flexShrink: 0, paddingTop: header ? 0 : 8, paddingBottom: header ? 6 : 8, ...(last ? {} : { borderBottomWidth: 1, borderColor: c.ink(header ? 0.12 : 0.07) }) }}>
    {cells.map((cell, i) => <div key={i} role={header ? 'columnheader' : 'cell'} style={{ display: 'flex', ...widths[i] }}>{show(cell)}</div>)}
  </div>
}

function Skipped({ machines }: { machines: readonly SkippedMachine[] }) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
    <Disclosure testId="update-all-skipped" label={`${machines.length} skipped`} open={open} toggle={() => setOpen(!open)} />
    {open && <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 16 }}>
      {machines.map((machine) => <div key={machine.id} style={{ display: 'flex', gap: COLUMN.gap }}>
        <div style={{ display: 'flex', width: COLUMN.machine - 16, flexShrink: 0 }}><Label color={t.textSecondary} size={13} lineHeight={18} truncate>{machine.name}</Label></div>
        <Label color={t.textSecondary} size={13} lineHeight={18} style={{ flexShrink: 1, minWidth: 0 }}>{machine.reason}</Label>
      </div>)}
    </div>}
  </div>
}
