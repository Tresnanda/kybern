// The one button for every machine on Settings › Machines and Settings › Agents. It is there whenever there is more than one
// machine: "Update all" when something is behind, "Check for updates" when nothing is.
import { Button } from '../kit/Button.tsx'
import { Tip } from '../nav/overlay.tsx'
import { agentLines } from './plan.ts'
import { isSettled } from './run.ts'
import { checkEveryMachine, openUpdateAll, startUpdateAll, useUpdateAll, useUpdatePlan } from './store.ts'

export function EveryMachineButton({ scope, size = 'sm' }: { scope: 'kybern' | 'agents'; size?: 'sm' | 'md' }) {
  const plan = useUpdatePlan(scope)
  const updating = useUpdateAll((s) => s.run !== null && !isSettled(s.run))
  const checking = useUpdateAll((s) => !!s.checking[scope])
  const some = plan.machines.length > 0
  // Kybern restarts, so it asks first; agents do not.
  const act = () => (!some ? void checkEveryMachine(scope) : scope === 'kybern' ? openUpdateAll(scope) : startUpdateAll(plan, scope))
  const name = updating ? 'Updating…' : checking ? 'Checking…' : some ? 'Update all' : 'Check for updates'
  const button = <div style={{ display: 'flex' }}><Button testId={`${scope === 'kybern' ? 'machines' : 'agents'}-update-all`} size={size} busy={updating || checking} onClick={act}>{name}</Button></div>
  const lines = scope === 'agents' && some ? agentLines(plan) : []
  return lines.length ? <Tip label={lines.join('\n')} side="bottom" size={80}>{button}</Tip> : button
}
