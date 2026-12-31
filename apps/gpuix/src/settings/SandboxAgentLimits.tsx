// Settings → Sandboxes, what agents may do with sandboxes by themselves: how many, how large, and how many agents. The daemon
// holds them to it. Whether they may at all is each project's (`ProjectSandboxes.tsx`).
import { SANDBOX_AGENT_LIMITS } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import type { SandboxAgentSettings } from '../../../../packages/kybern-client/src/types.ts'
import { NumberField } from '../kit/NumberField.tsx'
import { Row, Section } from './controls.tsx'
import { SandboxMonthlyLimit } from './SandboxMonthlyLimit.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

const LIMITS: readonly { key: keyof SandboxAgentSettings; title: string; max: number }[] = [
  { key: 'max_sandboxes', title: 'Sandboxes in all projects', max: 50 },
  { key: 'max_cpus', title: 'CPUs per sandbox', max: 128 },
  { key: 'max_children', title: 'Agents per thread', max: 50 },
]

/** What a month may cost, then what agents may start. */
export function SandboxLimits() {
  const { settings } = useSettings()
  if (!settings) return null
  const limits = { ...SANDBOX_AGENT_LIMITS, ...settings.sandboxes?.agents }
  const change = (key: keyof SandboxAgentSettings, value: number) => {
    const current = latestSettings()?.sandboxes
    void updateSettings({ sandboxes: { ...current, agents: { ...current?.agents, [key]: value } } })
  }
  return <Section title="Limits">
    <SandboxMonthlyLimit key="month" />
    {settings.sandboxes && LIMITS.map(({ key, title, max }) => <Row key={key} title={title} testId={`sandbox-limit-${key}`}>
      <NumberField label={title} testId={`sandbox-limit-${key}-field`} min={1} max={max} width={72} value={limits[key]} onCommit={(value) => change(key, value)} />
    </Row>)}
  </Section>
}
