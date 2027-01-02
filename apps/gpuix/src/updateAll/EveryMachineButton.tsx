// The one button for every machine on Settings › Machines and Settings › Agents, when there is more than one: "Update all" when
// something is behind, and on Agents "Check for updates" when nothing is (a computer's own sheet has that for Kybern).
import { Button } from '../kit/Button.tsx'
import { Tip } from '../nav/overlay.tsx'
import { agentLines } from './plan.ts'
import { isSettled } from './run.ts'
import { checkEveryMachine, openUpdateAll, startUpdateAll, useUpdateAll, useUpdatePlan } from './store.ts'

export function EveryMachineButton({ scope, size = 'sm', whenBehind = false }: { scope: 'kybern' | 'agents'; size?: 'sm' | 'md'; /** Only while something is behind or updating: the page has another place to look for updates. */ whenBehind?: boolean }) {
  const plan = useUpdatePlan(scope)
  const updating = useUpdateAll((s) => s.run !== null && !isSettled(s.run))
  const checking = useUpdateAll((s) => !!s.checking[scope])
  const some = plan.machines.length > 0
  if (whenBehind && !some && !updating) return null
  // Kybern restarts, so it asks first; agents do not.
  const act = () => (!some ? void checkEveryMachine(scope) : scope === 'kybern' ? openUpdateAll(scope) : startUpdateAll(plan, scope))
  const name = updating ? 'Updating…' : checking ? 'Checking…' : some ? 'Update all' : 'Check for updates'
  const button = <div style={{ display: 'flex' }}><Button testId={`${scope === 'kybern' ? 'machines' : 'agents'}-update-all`} size={size} busy={updating || checking} onClick={act}>{name}</Button></div>
  const lines = scope === 'agents' && some ? agentLines(plan) : []
  return lines.length ? <Tip label={lines.join('\n')} side="bottom" size={80}>{button}</Tip> : button
}
