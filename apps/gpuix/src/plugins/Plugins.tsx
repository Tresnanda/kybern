// Settings › Plugins: explicit copies of declarations; never package files or credentials.
import { useMemo, useState } from 'react'
import type { PluginsNetworkView } from '../../../../packages/kybern-client/src/types.ts'
import { contentsText, pluginRows, providerName, jobText, type PluginFilter, type PluginRow } from '../../../../packages/kybern-client/src/pluginSync.ts'
import { Button } from '../kit/Button.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { MachineCell } from '../machines/MachineCell.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine } from '../machines/index.ts'
import { ErrorText, Hint } from '../kit/Dialog.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from '../settings/controls.tsx'
import { CopyPluginSheet } from './CopyPluginSheet.tsx'
import { refreshPlugins, usePluginsView } from './store.ts'
import { RowDetail, RowTitle } from '../settings/type.tsx'

/** A daemon's note about what it could not list, "cursor: Cached plugins only", in the agent's own name. */
export const warningText = (text: string) => text.replaceAll('`', '').replace(/^([\w-]+): (.*?)\.?$/s, (_, provider: string, rest: string) => {
  const name = providerName(provider as Parameters<typeof providerName>[0])
  return rest.startsWith(name) ? `${rest}.` : `${name}: ${rest}.`
})

/** Beside the page's title: a plugin installed in an agent shows here after it. */
export function PluginsHeaderAction() {
  const { loading } = usePluginsView()
  return <Button testId="plugins-refresh" busy={loading} onClick={() => void refreshPlugins()}>Refresh</Button>
}

export function Plugins({ inlineSheet = false }: { inlineSheet?: boolean }) {
  const t = useTheme()
  const { view, error, loading } = usePluginsView()
  const [query, setQuery] = useState(''), [filter, setFilter] = useState<PluginFilter>('all'), [limit, setLimit] = useState(50)
  // Freeze the entire review. Refreshes cannot silently change what Confirm authorizes.
  const [review, setReview] = useState<{ view: PluginsNetworkView; rows: PluginRow[]; target?: string } | null>(null)
  const all = useMemo(() => view ? pluginRows(view) : [], [view])
  const rows = useMemo(() => view ? pluginRows(view, query, filter) : [], [view, query, filter])
  if (!view) return <Section title="Plugins"><Row title="" description={error ? <ErrorText>{error}</ErrorText> : <Hint>{loading ? 'Reading plugins on your machines…' : 'Connect to a machine to see its plugins.'}</Hint>} /></Section>
  const several = view.machines.length > 1
  const incomplete = view.machines.filter(m => m.inventory?.warnings.length)
  const jobs = view.machines.flatMap(m => m.inventory?.jobs ?? []).slice(0, 12)
  return <>
    {several && <Section title="Machines">
      {view.machines.map(machine => {
        const missing = all.filter(r => !r.different && r.cells.some(c => c.machine.id === machine.id && c.state === 'missing') && r.cells.some(c => c.state === 'same' && !c.plugin?.problem))
        return <div key={machine.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 16 }}>
          <MachineBadge glyph={glyphOfMachine(machine.id)} size={20} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, minWidth: 0 }}>
            <RowTitle>{machine.name + (machine.is_self ? ' (this computer)' : '')}</RowTitle>
            <RowDetail>{machine.state === 'reported' ? machine.inventory?.plugins.length === 1 ? '1 plugin' : `${machine.inventory?.plugins.length ?? 0} plugins` : machine.detail ?? (machine.state === 'offline' ? 'Offline · copies wait for it' : 'Update Kybern or check Files access')}</RowDetail>
          </div>
          {missing.length > 0 && <Button testId={`plugins-missing-${machine.id}`} size="sm" variant="secondary" onClick={() => setReview({view, rows: missing, target: machine.id})}>{`Copy ${missing.length} missing…`}</Button>}
        </div>
      })}
    </Section>}
    <Section accessory={several ? <Segmented testId="plugins-filter" size="sm" aria-label="Show plugins" value={filter} onChange={v => {setFilter(v as PluginFilter);setLimit(50)}} options={[
      {value: 'all', label: 'All', count: all.length}, {value: 'different', label: 'Different', count: all.filter(r => r.different).length}, {value: 'missing', label: 'Missing', count: all.filter(r => r.missing).length},
    ]} /> : undefined}>
      <div style={{display: 'flex', padding: 12}}><SearchField testId="plugins-search" label="Search plugins" placeholder="Search plugins" value={query} onChange={v => {setQuery(v);setLimit(50)}} width="100%" /></div>
      {rows.slice(0, limit).map(row => <div key={row.key} testId={`plugin-${row.key}`} style={{display: 'flex', alignItems: 'center', gap: 12, padding: 16}}>
        <div style={{display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0}}>
          <RowTitle>{row.plugin.name}</RowTitle>
          <RowDetail>{[providerName(row.plugin.provider), row.plugin.version ?? (row.plugin.kind === 'marketplace' ? 'Marketplace' : null), row.plugin.enabled === false ? 'Off' : null].filter(Boolean).join(' · ')}</RowDetail>
          {row.plugin.kind !== 'marketplace' && <RowDetail truncate>{contentsText(row.plugin)}</RowDetail>}
          {row.plugin.problem && <RowDetail>{row.plugin.problem}</RowDetail>}
        </div>
        {several && <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>{row.cells.map(c => <MachineCell key={c.machine.id} machine={c.machine} state={c.state} />)}</div>}
        {several && <Button testId={`plugin-copy-${row.key}`} size="sm" variant="secondary" disabled={!row.cells.some(c => c.plugin && !c.plugin.problem && c.state !== 'unknown')} onClick={() => setReview({view, rows: [row]})}>Copy…</Button>}
      </div>)}
      {!rows.length && <Row title={all.length ? 'No plugins match' : 'No plugins yet'} description={all.length ? undefined : 'Install a plugin in your agent, then refresh.'} />}
      {rows.length > limit && <Row title=""><Button testId="plugins-more" variant="ghost" onClick={() => setLimit(n => n + 50)}>Show more</Button></Row>}
    </Section>
    {jobs.length > 0 && <Section title="Recent copies">{jobs.map(job => <Row key={job.id} title={`${job.plugin_id} → ${view.machines.find(m => m.id === job.target)?.name ?? job.target}`} description={jobText(job)} />)}</Section>}
    {error && <Section title="Unable to refresh"><Row title="" description={<ErrorText>{error}</ErrorText>} /></Section>}
    {incomplete.length > 0 && <Section title="Some plugins aren’t listed">{incomplete.map(m => <Row key={m.id} title={m.name} description={m.inventory!.warnings.map(warningText).join(' ')} />)}</Section>}
    {review && <CopyPluginSheet view={review.view} rows={review.rows} targetId={review.target} close={() => {setReview(null);void refreshPlugins()}} inline={inlineSheet} />}
  </>
}
