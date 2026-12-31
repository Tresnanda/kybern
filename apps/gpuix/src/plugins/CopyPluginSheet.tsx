import { Children, useEffect, useMemo, useState, type ReactNode } from 'react'
import { problemSentence } from '../problems/sentence.ts'
import type { MachinePlugin, PluginsNetworkView, PluginsMachineView, PluginCopyOutcome } from '../../../../packages/kybern-client/src/types.ts'
import { contentsText, pluginCopyRequest, pluginKey, providerName, jobText, type PluginRow } from '../../../../packages/kybern-client/src/pluginSync.ts'
import { Dialog } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { Select } from '../kit/Select.tsx'
import { MachineChoice, MachineChoices } from '../machines/MachineChoices.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { Label, useTheme } from '../ui.tsx'
import { useControls } from '../kit/controls.ts'
import { copyPlugin, pluginsClient } from './store.ts'
import { isWindowVisible } from '../native/visibility.ts'

interface Plan {source: PluginsMachineView; plugin: MachinePlugin}
function InlineFrame({ children, testId }: { children: ReactNode; testId?: string; onClose: () => void; width: number; busy?: boolean }) {
  const t = useTheme(), c = useControls()
  return <div testId={testId} style={{display: 'flex', flexDirection: 'column', width: 480, maxHeight: 880, alignSelf: 'center', borderRadius: 16, borderWidth: 1, borderColor: c.ink(.1), backgroundColor: t.v('--popover')}}>{children}</div>
}

export function CopyPluginSheet({view, rows, targetId, close, inline = false}: {view: PluginsNetworkView; rows: PluginRow[]; targetId?: string; close: () => void; inline?: boolean}) {
  const t = useTheme(), Frame = inline ? InlineFrame : Dialog
  const single = rows.length === 1
  const sources = single ? rows[0]!.cells.filter(c => c.plugin && !c.plugin.problem && c.state !== 'unknown').map(c => c.machine) : []
  const [sourceId, setSource] = useState(sources.find(m => m.is_self)?.id ?? sources[0]?.id)
  const plans = useMemo<Plan[]>(() => rows.flatMap(row => {
    const cell = single ? row.cells.find(c => c.machine.id === sourceId) : row.cells.find(c => c.plugin && !c.plugin.problem && c.state === 'same')
    return cell?.plugin ? [{source: cell.machine, plugin: cell.plugin}] : []
  }), [rows, sourceId, single])
  const targets = view.machines.filter(m => (!single || m.id !== sourceId) && (m.state === 'reported' || m.state === 'offline'))
  const [chosen, setChosen] = useState(new Set(targetId ? [targetId] : targets.filter(m => rows.every(r => r.cells.some(c => c.machine.id === m.id && c.state === 'missing'))).map(m => m.id)))
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [results, setResults] = useState<(PluginCopyOutcome & {plugin: string})[] | null>(null)
  const [live, setLive] = useState<PluginsNetworkView | null>(null)
  const selected = targets.filter(m => chosen.has(m.id))
  const differs = plans.some(p => selected.some(m => m.inventory?.plugins.some(other => pluginKey(other) === pluginKey(p.plugin) && other.fingerprint !== p.plugin.fingerprint)))
  const toggle = (id: string, on: boolean) => setChosen(before => {const next = new Set(before);if(on) next.add(id);else next.delete(id);return next})
  const dismiss = () => {if (!busy) close()}
  const confirm = async () => {
    setBusy(true);setError('')
    const done: (PluginCopyOutcome & {plugin: string})[] = []
    try {
      for (const plan of plans) {
        try { const result = await copyPlugin(pluginCopyRequest(plan.source, plan.plugin, selected.filter(m => m.id !== plan.source.id), view, differs)); done.push(...result.targets.map(t => ({...t, plugin: plan.plugin.name}))) }
        catch (e) {done.push({machine: '', name: plan.source.name, plugin: plan.plugin.name, outbox_id: null, result: null, error: problemSentence(e, { action: `copy ${plan.plugin.name}` })})}
      }
      setResults(done)
    } finally {setBusy(false)}
  }
  // Remote-source jobs are read from that source's inventory; outbox notifications alone are local.
  useEffect(() => {
    if (!results?.some(r => r.outbox_id)) return
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      if (stopped) return
      try {
        if (isWindowVisible()) {
          const next = await pluginsClient()?.call('plugins.network_view', {})
          if (!stopped && next) {
            setLive(next)
            const jobs = next.machines.flatMap(m => m.inventory?.jobs ?? [])
            if (results.every(r => !r.outbox_id || jobs.some(j => j.id === r.outbox_id && j.state !== 'queued' && j.state !== 'sending'))) return
          }
        }
      } catch { /* Keep the submitted jobs visible; Refresh can retry after reconnect. */ }
      if (!stopped) timer = setTimeout(() => void read(), 3000)
    }
    void read();return () => {stopped = true;clearTimeout(timer)}
  }, [results])
  const where = selected.length === 1 ? selected[0]!.name : `${selected.length} machines`
  return <Frame testId="plugin-copy-sheet" onClose={dismiss} busy={busy} width={480}>
    <DialogHeader title={results ? 'Copying plugins' : single ? `Copy ${plans[0]?.plugin.name ?? 'plugin'}` : `Copy ${rows.length} plugins`} description={results ? results.some(r => r.outbox_id) ? 'You can close this. A machine that is offline installs them when it returns.' : undefined : 'A plugin can run its own hooks, tools and servers on the machine it goes to.'} onClose={dismiss} />
    <DialogBody footer scroll>
      {results ? <div testId="plugin-copy-results" style={{display: 'flex', flexDirection: 'column'}}><Rows>{results.map((r, i) => {
        const job = live?.machines.flatMap(m => m.inventory?.jobs ?? []).find(j => j.id === r.outbox_id)
        const message = job ? jobText(job) : r.result?.message ?? r.error ?? 'Queued · installs when reachable'
        return <div key={i} style={{display: 'flex', flexDirection: 'column', gap: 2}}><Label color={t.text} size={14} lineHeight={20} weight={500}>{single ? r.name : `${r.plugin} on ${r.name}`}</Label><Hint color={r.error || job?.state === 'failed' ? t.red : undefined}>{message}</Hint></div>
      })}</Rows></div> : <>
        {sources.length > 1 && <Field label="From"><Select testId="plugin-source" label="From" value={sourceId} disabled={busy} options={sources.map(m => ({value: m.id, label: m.name}))} onValueChange={v => {setSource(v);setChosen(new Set())}} /></Field>}
        <Field label={single ? 'Contains' : 'Plugins'}><Rows>{plans.map(({source, plugin}) => <div key={pluginKey(plugin)} style={{display: 'flex', flexDirection: 'column', gap: 2}}>
          <Label color={t.text} size={14} lineHeight={20} weight={500}>{single ? contentsText(plugin) : `${plugin.name} · ${providerName(plugin.provider)}`}</Label>
          {!single && <Label color={t.text} size={13} lineHeight={18}>{contentsText(plugin)}</Label>}
          <Hint>{[single && providerName(plugin.provider), plugin.version, plugin.enabled === false && 'Disabled', !single && `from ${source.name}`].filter(Boolean).join(' · ')}</Hint>
          <Hint>{plugin.source ?? 'Source unavailable'}</Hint>
          {Object.keys(plugin.resources).length > 0 && <Hint>{Object.entries(plugin.resources).map(([key, values]) => `${key}: ${values.join(', ') || 'none'}`).join(' · ')}</Hint>}
          {plugin.contents.notes.map((note, i) => <Hint key={i}>{note}</Hint>)}
        </div>)}</Rows></Field>
        <Field label="To"><MachineChoices label="To" multiple>{targets.map(m => {
          const existing = plans.map(p => m.inventory?.plugins.find(v => pluginKey(v) === pluginKey(p.plugin))).filter(Boolean)
          const different = existing.filter(p => plans.some(plan => pluginKey(plan.plugin) === pluginKey(p!) && plan.plugin.fingerprint !== p!.fingerprint))
          const unknown = !m.inventory || plans.some(p => m.inventory!.warnings.some(w => w.startsWith(p.plugin.provider)))
          const detail = m.state === 'offline' ? 'Offline · installs when it returns' : unknown ? 'Couldn’t read its plugins' : different.length ? `Has ${different.length === 1 ? different[0]!.version ?? 'another version' : 'other versions'}${different.some(p => p!.enabled === false) ? ', disabled' : ''}` : existing.length ? 'Has it' : undefined
          return <MachineChoice key={m.id} multiple testId={`plugin-to-${m.id}`} machineId={m.id} name={m.name} online={m.state !== 'offline'} detail={detail} checked={chosen.has(m.id)} disabled={busy} onSelect={() => toggle(m.id, !chosen.has(m.id))} />
        })}</MachineChoices></Field>
        {error && <ErrorText>{error}</ErrorText>}
      </>}
    </DialogBody>
    <DialogFooter>{results ? <Button size="lg" testId="plugin-copy-close" variant="primary" onClick={dismiss}>Done</Button> : <>
      <Button size="lg" testId="plugin-copy-close" variant="secondary" disabled={busy} onClick={dismiss}>Cancel</Button>
      {/* Naming the replacement on the button is the consent: a different version is only replaced through it. */}
      <Button size="lg" testId="plugin-copy-confirm" variant={differs ? 'destructive' : 'primary'} busy={busy} disabled={!plans.length || !selected.length} onClick={() => void confirm()}>{selected.length ? differs ? `Replace on ${where}` : `Copy to ${where}` : 'Copy'}</Button>
    </>}</DialogFooter>
  </Frame>
}

/** Facts to read in one outlined list, like the machines under it. */
function Rows({ children }: { children: ReactNode }) {
  const c = useControls()
  return <div style={{display: 'flex', flexDirection: 'column', borderRadius: 10, borderWidth: 1, borderColor: c.ink(0.1)}}>
    {Children.toArray(children).map((row, i) => <div key={i} style={{display: 'flex', flexDirection: 'column', paddingTop: 10, paddingBottom: 10, paddingLeft: 12, paddingRight: 12, ...(i ? {borderTopWidth: 1, borderColor: c.ink(0.07)} : {})}}>{row}</div>)}
  </div>
}
