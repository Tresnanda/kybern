// Settings › Agents: the installed agents. A row says what someone has to know now (why an agent can't run, a new version, a
// failed update) with the one action that applies, and opens to that agent's own settings, its program and its update check.
import { useEffect, useState, type ReactNode } from 'react'
import { loadHarnessUpdates, updateHarnesses, updateOnAllMachines, useHarnessUpdates } from '../harnessUpdates/store.ts'
import { useNetwork } from '../machines/network.ts'
import { machineHub } from '../machines/index.ts'
import type { HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/kybern-client/src/types.ts'
import { requireClient } from '../state.ts'
import { setUpAgent } from '../problems/actions.ts'
import { agentPlan } from '../problems/install.ts'
import { problemLine } from '../problems/describe.ts'
import { plainSentence } from '../../../../packages/kybern-client/src/problems.ts'
import { AGENT_NAMES } from '../onboarding/model.ts'
import { loadProviders } from '../nav/live.ts'
import { canCheckForUpdates, canUpdateNow, discoveryNote, failureDetail, updateLine } from './installedAgentsModel.ts'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { Button } from '../kit/Button.tsx'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Row, Section, SubRow } from './controls.tsx'
import { RowDetail, RowTitle, RowValue } from './type.tsx'

/** While an update waits or runs, its status is re-read on this interval; otherwise the list is read once. */
const BUSY_POLL_MS = 2000
const TILE = 28
/** Where the text of an agent's own rows starts: under its name. */
export const AGENT_INSET = TILE + 12

export function InstalledAgents({ providers, customBinary, settingsOf }: { providers: ProviderStatus[]; customBinary: (kind: ProviderKind) => boolean; settingsOf?: (provider: ProviderStatus) => ReactNode[] }) {
  const records = useHarnessUpdates((s) => s.records)
  const updating = useHarnessUpdates((s) => s.starting)
  const allMachines = useHarnessUpdates((s) => s.allMachines)
  const members = useNetwork().status?.members ?? []
  const [failure, setFailure] = useState<{ kind: ProviderKind; text: string } | null>(null)
  const [starting, setStarting] = useState<ProviderKind | null>(null)
  const busy = records.some((record) => record.status === 'waiting' || record.status === 'updating')
  useEffect(() => { void loadHarnessUpdates() }, [])
  // Follow a running update to its result; a daemon too old to send `harness_updates.changed` needs the re-read.
  useEffect(() => {
    if (!busy) return
    const timer = setTimeout(() => void loadHarnessUpdates(), BUSY_POLL_MS)
    return () => clearTimeout(timer)
  }, [busy, records])
  // An update that just finished may have changed a version.
  const [wasBusy, setWasBusy] = useState(false)
  useEffect(() => { if (wasBusy && !busy) void loadProviders(true); setWasBusy(busy) }, [busy])
  const check = async (kind: ProviderKind) => {
    setStarting(kind); setFailure(null)
    try { await requireClient().call('harness_updates.run', { kind }); await loadHarnessUpdates() } catch (e) { setFailure({ kind, text: problemLine(e, { action: `check ${AGENT_NAMES[kind] ?? kind} for updates` }) }) } finally { setStarting(null) }
  }
  const nameOf = (id: string) => members.find((member) => member.machine_id === id)?.name ?? 'Another machine'
  // Only with other machines to reach: on one machine, Update now is the same thing.
  const everywhere = members.length > 1
    ? <Button testId="agents-update-all-machines" size="sm" busy={allMachines} disabled={allMachines} onClick={() => void updateOnAllMachines(nameOf, machineHub().localMachineId)}>Update on all machines</Button>
    : null
  return (
    <Section {...(everywhere ? { title: 'Installed', accessory: everywhere } : {})}>
      {providers.map((provider) => {
        const record = records.find((item) => item.kind === provider.kind)
        return <AgentRow key={provider.kind} provider={provider} record={record} customBinary={customBinary(provider.kind)} settings={settingsOf?.(provider) ?? []}
          failure={failure?.kind === provider.kind ? failure.text : null}
          checkable={canCheckForUpdates(provider, record, customBinary(provider.kind))}
          updatable={canUpdateNow(provider, record, customBinary(provider.kind))}
          starting={starting === provider.kind || updating.includes(provider.kind)} anyStarting={starting !== null} onCheck={() => void check(provider.kind)}
          onUpdate={() => void updateHarnesses([provider.kind])} />
      })}
    </Section>
  )
}

function AgentRow({ provider, record, customBinary, settings, failure, checkable, updatable, starting, anyStarting, onCheck, onUpdate }: {
  provider: ProviderStatus; record: HarnessUpdate | undefined; customBinary: boolean; settings: ReactNode[]; failure: string | null
  checkable: boolean; updatable: boolean; starting: boolean; anyStarting: boolean; onCheck: () => void; onUpdate: () => void
}) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const state = provider.available ? null : <RowDetail>{(provider.unavailable_reason && plainSentence(provider.unavailable_reason)) ?? 'Not found on this machine.'}</RowDetail>
  const note = discoveryNote(provider)
  const update = failure ? { text: failure, tone: 'warning' as const } : provider.available ? updateLine(record) : null
  // "Up to date" is for who looks: it stands with the update check inside. The closed row speaks up only for news; while it is open
  // the check says everything itself, so a running check never moves the rows.
  const old = !failure && (record?.status === 'current' || record?.status === 'updated' || record?.status === 'unsupported') && !updatable
  const quiet = old || (open && checkable && !updatable)
  const running = record?.status === 'waiting' || record?.status === 'updating'
  const detail = failure ? null : failureDetail(record)
  const [details, setDetails] = useState(false)
  // What gets an agent that can't run going, where Kybern has a command for it; a binary the user set is theirs to fix.
  const wanted = provider.available || customBinary ? null : provider.binary_path ? 'update' : 'install'
  const setup = wanted && agentPlan(provider.kind, wanted, true) ? wanted : null
  // Trailing: the version it reports; "Not installed" when no binary was found and there is no Install to say so.
  const trailing = provider.version ?? (provider.available || provider.binary_path || setup ? null : 'Not installed')
  const inside: ReactNode[] = [
    ...settings,
    provider.binary_path && <SubRow key="program" inset={AGENT_INSET}><Row title="Program"><RowValue font={FONT_MONO} truncate style={{ userSelect: 'text' }}>{startTruncate(provider.binary_path, 44)}</RowValue></Row></SubRow>,
    checkable && !updatable && <SubRow key="update" inset={AGENT_INSET}><Row title="Updates" {...(update ? { description: <RowDetail color={update.tone === 'warning' ? t.warning : t.textTertiary}>{update.text || 'Updating…'}</RowDetail> } : {})}>
      <Button testId={`agent-check-${provider.kind}`} disabled={anyStarting || running} busy={starting || running} onClick={onCheck}>
        {running ? (record?.status === 'waiting' ? 'Waiting…' : 'Updating…') : starting ? 'Checking…' : 'Check now'}
      </Button>
    </Row></SubRow>,
  ].filter((row) => !!row)
  const toggle = () => setOpen((value) => !value)
  const opens = inside.length > 0
  return <div style={{ display: 'flex', flexDirection: 'column' }}>
    {/* The press area and the buttons stand side by side: Update now must not open the row. */}
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 52, paddingRight: 16, ...(opens ? { hover: { backgroundColor: t.hover } } : {}) }}>
      <div testId={`agent-open-${provider.kind}`} {...(opens ? { role: 'button', tabIndex: 0, 'aria-label': `${provider.display_name} settings`, 'aria-expanded': open, onClick: toggle, onKeyDown: (e: { key?: string }) => { if (e.key === 'enter' || e.key === 'space') toggle() } } : {})}
        style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, flexShrink: 1, minWidth: 0, alignSelf: 'stretch', paddingLeft: 16, paddingTop: 10, paddingBottom: 10, ...(opens ? { cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 } } : {}) }}>
        <div style={{ display: 'flex', flexShrink: 0, opacity: provider.available ? 1 : 0.55 }}><AgentTile name={provider.display_name} kind={provider.kind} size={TILE} /></div>
        <div testId={`agent-row-${provider.kind}`} style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <RowTitle truncate>{provider.display_name}</RowTitle>
          {state}
          {note && <RowDetail>{note}</RowDetail>}
          {update && !quiet && <RowDetail color={update.tone === 'warning' ? t.warning : t.textTertiary}>{update.text}</RowDetail>}
          {detail && details && <div testId={`agent-failure-detail-${provider.kind}`}><RowDetail font={FONT_MONO} style={{ maxWidth: 451, userSelect: 'text' }}>{detail}</RowDetail></div>}
        </div>
        {trailing && <RowValue color={t.textTertiary} style={{ flexShrink: 0 }}>{trailing}</RowValue>}
      </div>
      {detail && !details && <Button testId={`agent-failure-details-${provider.kind}`} size="sm" variant="ghost" onClick={() => setDetails(true)}>Show details</Button>}
      {setup && <Button testId={`agent-setup-${provider.kind}`} onClick={() => void setUpAgent(provider.kind, setup, { done: () => void loadProviders(true) }).catch(() => {})}>{setup === 'install' ? 'Install' : 'Update'}</Button>}
      {updatable && !running && <Button testId={`agent-update-${provider.kind}`} disabled={anyStarting || starting} busy={starting} onClick={onUpdate}>Update now</Button>}
      {opens && <div onClick={toggle} style={{ display: 'flex', alignItems: 'center', alignSelf: 'stretch', cursor: 'pointer' }}><Chevron open={open} size={14} color={t.iconSecondary} /></div>}
    </div>
    {open && inside}
  </div>
}

/** A long path keeps its end, where the executable's name is. */
const startTruncate = (path: string, max = 58) => path.length > max ? `…${path.slice(path.length - max + 1)}` : path
