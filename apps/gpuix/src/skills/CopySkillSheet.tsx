// "Copy <skill>…" (ADE-86): pick the machine that sends it, the machines it goes to and the harness folders it lands in, then
// see what happened on each. A machine with a different version is never preselected; choosing it turns the action into
// "Replace on <machine>" with a note that the old copy is kept there. Offline machines get it when they return (outbox).
import { problemSentence } from '../problems/sentence.ts'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { OUTBOX_CHANGED_NOTIFICATION, SKILL_HOMES, type OutboxItem, type SkillHome, type SkillNetworkEntry, type SkillsCopyResult, type SkillsNetworkView } from '../../../../packages/kybern-client/src/types.ts'
import {
  copyButtonLabel, copyOutcomeText, copyRequest, copyTargets, defaultSource, readersText, SKILL_HOME_DETAILS, skippedOf, sourceHomes, sourcesOf,
} from '../../../../packages/kybern-client/src/skillSync.ts'
import { Dialog } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { Select } from '../kit/Select.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { MachineChoice, MachineChoices } from '../machines/MachineChoices.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine } from '../machines/index.ts'
import { DialogBody, DialogFooter, DialogHeader, Disclosure, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { copySkill, skillsClient } from './store.ts'

/** `inline` draws the sheet in the window instead of a popup layer (native fixtures, whose captures leave popups out). */
export function CopySkillSheet({ view, entry, close, inline = false }: { view: SkillsNetworkView; entry: SkillNetworkEntry; close: () => void; inline?: boolean }) {
  const t = useTheme()
  const c = useControls()
  const Frame = inline
    ? ({ children, testId }: { children: ReactNode; testId?: string; onClose: () => void; width: number; busy?: boolean }) => <div testId={testId} style={{ display: 'flex', flexDirection: 'column', width: 440, alignSelf: 'center', borderRadius: 16, borderWidth: 1, borderColor: c.ink(0.1), backgroundColor: t.v('--popover') }}>{children}</div>
    : Dialog
  const sources = sourcesOf(view, entry)
  const [sourceId, setSourceId] = useState(() => defaultSource(view, entry)?.id ?? null)
  const source = sources.find((machine) => machine.id === sourceId) ?? null
  const targets = useMemo(() => (source ? copyTargets(view, entry, source.id) : []), [view, entry, source?.id])
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const chosen = picked ?? new Set(targets.filter((target) => target.preselected).map((target) => target.machine.id))
  const [homes, setHomes] = useState<SkillHome[] | null>(null)
  const origin = source ? sourceHomes(entry, source.id) : []
  const folders = homes ?? origin
  // A new source proposes its own targets and folders.
  useEffect(() => { setPicked(null); setHomes(null) }, [source?.id])
  const selected = targets.filter((target) => chosen.has(target.machine.id))
  const replacing = selected.filter((target) => target.state === 'different')
  const extra = folders.filter((home) => !origin.includes(home))
  const skipped = source ? skippedOf(entry, source.id) : []
  const [busy, setBusy] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<SkillsCopyResult | null>(null)
  const title = entry.display_name || entry.name
  const dismiss = () => { if (!busy) close() }
  const ready = !!source && folders.length > 0 && (selected.length > 0 || extra.length > 0)
  const toggle = (id: string, on: boolean) => { const next = new Set(chosen); if (on) next.add(id); else next.delete(id); setPicked(next) }

  const copy = async () => {
    if (!ready || !source) return
    setBusy(true); setError('')
    try {
      const request = copyRequest(entry, source, selected, folders, replacing.length > 0)
      // Folders the source lacks are added on the source too, at once.
      if (extra.length) request.to.push({ machine: source.id, homes: folders })
      setResult(await copySkill(request))
    } catch (e) { setError(problemSentence(e, { action: 'copy the skills' })) } finally { setBusy(false) }
  }

  if (result) return <Frame onClose={close} width={440} testId="skill-copy-sheet">
    <DialogHeader title={`Copying ${title}`} description={result.targets.some((target) => target.state === 'queued') ? 'You can close this. A machine that is offline gets it when it returns.' : undefined} onClose={close} />
    <DialogBody footer scroll>
      <div testId="skill-copy-result" style={{ display: 'flex', flexDirection: 'column' }}>
        <MachineChoices label="Results">{result.targets.map((target) => <OutcomeRow key={target.machine_id} outcome={target} />)}</MachineChoices>
      </div>
      {(result.skipped?.length ?? 0) > 0 && <Hint>{`Left out: ${result.skipped!.join(', ')}`}</Hint>}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="skill-copy-done" onClick={close}>Done</Button></DialogFooter>
  </Frame>

  return <Frame onClose={dismiss} busy={busy} width={440} testId="skill-copy-sheet">
    <DialogHeader title={`Copy ${title}`} onClose={dismiss} />
    <DialogBody footer scroll>
      {!source ? <Hint>No machine that has this skill is online to send it.</Hint> : <>
        {sources.length > 1 && <Field label="From"><Select testId="skill-from" label="From" value={source.id} disabled={busy} options={sources.map((machine) => ({ value: machine.id, label: machine.name }))} onValueChange={setSourceId} /></Field>}
        {targets.length > 0 && <Field label="To"><MachineChoices label="To" multiple>
          {targets.map((target) => <MachineChoice key={target.machine.id} multiple testId={`skill-to-${target.machine.id}`} machineId={target.machine.id} name={target.machine.name} online={target.state !== 'offline' && target.selectable}
            checked={chosen.has(target.machine.id)} disabled={busy} selectable={target.selectable} detail={target.state === 'missing' ? undefined : target.detail} onSelect={() => toggle(target.machine.id, !chosen.has(target.machine.id))} />)}
        </MachineChoices></Field>}
        {/* It goes where it is on the source; other folders are there for the few who want them. */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Disclosure testId="skill-copy-choose-folders" label={`Folders: ${folders.map((home) => SKILL_HOME_DETAILS[home].path).join(', ') || 'none'}`} open={choosing} toggle={() => setChoosing(!choosing)} />
          {choosing && <FolderList selected={folders} disabled={busy} onChange={setHomes} />}
          {extra.length > 0 && <Hint>{`Also adds it to ${extra.map((home) => SKILL_HOME_DETAILS[home].path).join(' and ')} on ${source.name}.`}</Hint>}
        </div>
        {replacing.length > 0 && <div testId="skill-copy-replace"><Hint>{`The version on ${replacing.map((target) => target.machine.name).join(' and ')} moves to Kybern’s data folder there, so you can get it back.`}</Hint></div>}
        {skipped.length > 0 && <Hint>{`Left out: ${skipped.join(', ')}`}</Hint>}
        {error && <ErrorText testId="skill-copy-error">{error}</ErrorText>}
      </>}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" variant="secondary" disabled={busy} onClick={dismiss}>Cancel</Button>
      <Button size="lg" variant={replacing.length ? 'destructive' : 'primary'} testId="skill-copy-confirm" busy={busy} disabled={!ready} onClick={() => void copy()}>{selected.length ? copyButtonLabel(selected, replacing.length > 0) : source ? `Copy on ${source.name}` : 'Copy'}</Button>
    </DialogFooter>
  </Frame>
}

/** The seven harness folders with a box each: the path, who reads it. */
function FolderList({ selected, disabled, onChange }: { selected: readonly SkillHome[]; disabled: boolean; onChange: (homes: SkillHome[]) => void }) {
  const t = useTheme()
  const c = useControls()
  const toggle = (home: SkillHome, on: boolean) => onChange(SKILL_HOMES.filter((item) => (item === home ? on : selected.includes(item))))
  return <div testId="skill-copy-folders" style={{ display: 'flex', flexDirection: 'column', borderWidth: 1, borderColor: c.ink(0.08), borderRadius: RADIUS.lg, paddingTop: 2, paddingBottom: 2 }}>
    {SKILL_HOMES.map((home) => {
      const on = selected.includes(home)
      const detail = SKILL_HOME_DETAILS[home]
      return <div key={home} onClick={disabled ? undefined : () => toggle(home, !on)} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 34, paddingLeft: 10, paddingRight: 12, cursor: disabled ? 'default' : 'pointer' }}>
        <Checkbox testId={`skill-home-${home}`} aria-label={detail.path} checked={on} disabled={disabled} onCheckedChange={(next) => toggle(home, next)} />
        <Label color={t.text} size={13} lineHeight={18} font={FONT_MONO} style={{ flexShrink: 0 }}>{detail.path}</Label>
        <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{readersText(home)}</Label>
      </div>
    })}
  </div>
}

/** A target after the copy: queued items follow the outbox when this machine holds them. */
function OutcomeRow({ outcome }: { outcome: SkillsCopyResult['targets'][number] }) {
  const t = useTheme()
  const [item, setItem] = useState<OutboxItem | null>(null)
  useEffect(() => {
    const client = skillsClient()
    if (!client || !outcome.outbox_id) return
    return client.onNotification(OUTBOX_CHANGED_NOTIFICATION, (params) => { const next = params as OutboxItem; if (next.id === outcome.outbox_id) setItem(next) })
  }, [outcome.outbox_id])
  const failed = outcome.state === 'failed' || outcome.state === 'unsupported' || item?.state === 'failed' || item?.state === 'expired'
  const text = item?.state === 'delivered' ? 'Copied' : item && failed ? item.last_error ?? 'Not copied' : copyOutcomeText(outcome)
  return <div testId={`skill-outcome-${outcome.machine_id}`} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 40, paddingTop: 8, paddingBottom: 8, paddingLeft: 12, paddingRight: 12 }}>
    <MachineBadge glyph={glyphOfMachine(outcome.machine_id)} size={20} />
    <Label color={t.text} size={14} lineHeight={20} weight={500} style={{ flexShrink: 0 }}>{outcome.name}</Label>
    <Label color={failed ? t.red : t.textSecondary} size={13} lineHeight={18} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, textAlign: 'right' }}>{text}</Label>
  </div>
}
