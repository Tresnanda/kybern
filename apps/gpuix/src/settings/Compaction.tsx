// Compaction (issue #295): "Compact idle threads" for every agent in Settings › Agents, with a count of the accounts that choose
// for themselves (their pane in Settings › Accounts, `AccountIdleCompactionSelect`), and each agent's own limit in its settings there.
// Words are shared (`packages/kybern-client/src/compaction.ts`).
import {
  AUTO_COMPACT_CHOICES,
  IDLE_COMPACTION_HARNESSES,
  IDLE_COMPACTION_OPTIONS,
  autoCompactLabel,
  idleCompactionLabel,
} from '../../../../packages/kybern-client/src/compaction.ts'
import type { CompactionSettings, IdleCompaction, ProviderKind, ProviderStatus, Settings } from '../../../../packages/kybern-client/src/types.ts'
import { MenuItem, MenuSeparator, MenuSub } from '../nav/overlay.tsx'
import { AGENT_INSET } from './InstalledAgents.tsx'
import { Row, Select, SubRow } from './controls.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

const DEFAULT_COMPACTION: CompactionSettings = { idle: 'when_you_return' }

function compaction(settings: Settings | null | undefined): CompactionSettings {
  return settings?.compaction ?? DEFAULT_COMPACTION
}

/** How many accounts choose their own "Compact idle threads". */
export function accountOverrides(settings: Settings | null | undefined): number {
  return Object.values(settings?.providers ?? {}).reduce((count, provider) => count + Object.keys(provider?.idle_compaction ?? {}).length, 0)
}

export function overridesStatus(count: number): string | undefined {
  if (count === 0) return undefined
  return count === 1 ? '1 account uses its own setting.' : `${count} accounts use their own setting.`
}

/** One account's own choice, or `null` to follow the global one. */
export function setAccountIdleCompaction(kind: ProviderKind, instance: string, mode: IdleCompaction | null) {
  const settings = latestSettings()
  if (!settings) return
  const provider = settings.providers[kind] ?? { env: {} }
  const idle_compaction = { ...provider.idle_compaction }
  if (mode) idle_compaction[instance] = mode
  else delete idle_compaction[instance]
  void updateSettings({ providers: { ...settings.providers, [kind]: { ...provider, idle_compaction } } })
}

const change = (patch: Partial<CompactionSettings>) => void updateSettings({ compaction: { ...compaction(latestSettings()), ...patch } })

/** Settings › Agents: what happens to a long thread nobody has written in for a while, for every agent that can. */
export function IdleCompactionRow() {
  const { settings: s } = useSettings()
  if (!s) return null
  const current = compaction(s)
  const option = IDLE_COMPACTION_OPTIONS.find((item) => item.value === current.idle) ?? IDLE_COMPACTION_OPTIONS[0]!
  return <Row title="Compact idle threads" description={option.description} status={overridesStatus(accountOverrides(s))} shared="compaction">
    <Select label="Compact idle threads" testId="settings-idle-compaction" value={current.idle} options={IDLE_COMPACTION_OPTIONS.map(({ value, label }) => ({ value, label }))} onChange={(value) => change({ idle: value as IdleCompaction })} />
  </Row>
}

/** One agent's own limit, in its settings. */
export function AutoCompactRow({ provider }: { provider: ProviderStatus }) {
  const { settings: s } = useSettings()
  if (!s) return null
  const tokens = compaction(s).auto_compact_tokens?.[provider.kind] ?? null
  // A limit set somewhere else (the CLI, the settings file) keeps its place in the list.
  const choices = tokens === null || AUTO_COMPACT_CHOICES.includes(tokens) ? AUTO_COMPACT_CHOICES : [...AUTO_COMPACT_CHOICES, tokens].sort((a, b) => (a ?? 0) - (b ?? 0))
  const choose = (value: string) => {
    const thresholds = { ...compaction(latestSettings()).auto_compact_tokens }
    if (value) thresholds[provider.kind] = Number(value)
    else delete thresholds[provider.kind]
    change({ auto_compact_tokens: thresholds })
  }
  return <SubRow inset={AGENT_INSET}><Row title="Compact a thread at">
    <Select label={`${provider.display_name} auto-compact threshold`} testId={`settings-auto-compact-${provider.kind}`} compact value={tokens ? String(tokens) : ''}
      options={choices.map((choice) => ({ value: choice ? String(choice) : '', label: autoCompactLabel(choice) }))} onChange={choose} />
  </Row></SubRow>
}

/** The account ⋯ menu's "Compact idle threads": follow the global choice, or the account's own. */
export function AccountIdleCompaction({ kind, instance, testId }: { kind: ProviderKind; instance: string; testId: string }) {
  const { settings } = useSettings()
  if (!IDLE_COMPACTION_HARNESSES.includes(kind)) return null
  const own = settings?.providers[kind]?.idle_compaction?.[instance] ?? null
  const global = compaction(settings).idle
  return (
    <MenuSub id="idle-compaction" testId={testId} label="Compact idle threads" width={280}>
      <MenuItem id="idle-compaction-default" testId={`${testId}-default`} label={`Use default (${idleCompactionLabel(global)})`} checked={own === null} onSelect={() => setAccountIdleCompaction(kind, instance, null)} />
      <MenuSeparator />
      {IDLE_COMPACTION_OPTIONS.map(({ value, label }) => (
        <MenuItem key={value} id={`idle-compaction-${value}`} testId={`${testId}-${value}`} label={label} checked={own === value} onSelect={() => setAccountIdleCompaction(kind, instance, value)} />
      ))}
    </MenuSub>
  )
}

/** The same choice as a pop-up, for an account's detail pane in Settings › Accounts (null for agents without it). */
export function AccountIdleCompactionSelect({ kind, instance, testId }: { kind: ProviderKind; instance: string; testId: string }) {
  const { settings } = useSettings()
  if (!IDLE_COMPACTION_HARNESSES.includes(kind)) return null
  const own = settings?.providers[kind]?.idle_compaction?.[instance] ?? null
  const global = compaction(settings).idle
  // The pane is narrow: the default's own choice is named in the menu, not on the button.
  const options = [{ value: 'default', label: own ? `Use default (${idleCompactionLabel(global)})` : 'Use default' }, ...IDLE_COMPACTION_OPTIONS.map(({ value, label }) => ({ value, label }))]
  return <Select compact testId={testId} label="Compact idle threads" value={own ?? 'default'} options={options} onChange={(value) => setAccountIdleCompaction(kind, instance, value === 'default' ? null : value as IdleCompaction)} />
}
