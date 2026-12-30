// What sandboxes cost by project, at the end of the Usage page and for its period. Another bill than the agents', at the services,
// so the two are never added up. The sandboxes themselves are on the Sandboxes page.
import { useEffect, useState } from 'react'
import { sandboxSentence, sandboxSpendFigure, sandboxSpendText } from '../../../../packages/kybern-client/src/sandboxCost.ts'
import { SANDBOXES_FEATURE, type SandboxesCostResult } from '../../../../packages/kybern-client/src/types.ts'
import { Tabular } from '../kit/Tabular.tsx'
import { getClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import type { UsagePeriod } from './report.ts'

const DAY_MS = 86_400_000
/** Before there were any sandboxes. */
const EVER = '2020-01-01T00:00:00Z'

/** The last answer stays while the next one is read; without one there is nothing to say here. */
export function useSandboxCosts(period: UsagePeriod, revision: number, open: boolean): SandboxesCostResult | null {
  const [cost, setCost] = useState<SandboxesCostResult | null>(null)
  useEffect(() => {
    const client = getClient()
    if (!open || !client?.info?.features?.includes(SANDBOXES_FEATURE)) return
    let current = true
    // The page's days are UTC ones, and today is one of them.
    const since = period === 'all' ? EVER : new Date((Math.floor(Date.now() / DAY_MS) - Number(period) + 1) * DAY_MS).toISOString()
    client.call('sandboxes.cost', { since }).then((next) => { if (current) setCost(next) }, () => { if (current) setCost(null) })
    return () => { current = false }
  }, [period, revision, open])
  return cost
}

export function SandboxCosts({ cost }: { cost: SandboxesCostResult }) {
  const t = useTheme()
  const total = sandboxSpendText(cost.total)
  const line = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 } as const
  return <div testId="usage-sandboxes" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
    <div style={line}>
      <Label color={t.text} size={14} weight={600}>Sandboxes</Label>
      <Label color={t.text} size={13}>{total ? sandboxSentence(total) : 'Price unknown'}</Label>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {cost.projects.map((project) => <div key={project.project_id} testId={`usage-sandboxes-${project.project_id}`} style={{ ...line, paddingTop: 12, paddingBottom: 12, borderTopWidth: 1, borderColor: t.border }}>
        <Label color={t.text} size={13} truncate style={{ flexShrink: 1, minWidth: 0 }}>{project.project_name ?? 'Removed project'}</Label>
        <Tabular color={t.text} size={13} lineHeight={18}>{sandboxSpendFigure(project.cost)}</Tabular>
      </div>)}
    </div>
  </div>
}
