// A schedule's page (#297): what it asks, when it runs, which agent and machine run it, and its past runs.
// The agent row reuses the new chat's pickers (`composer/ModelPicker.tsx`, `PermissionPicker.tsx`, `Tray.tsx`), so a
// schedule is set up the way a chat is started.
import { useEffect, useMemo, useState } from 'react'
import { onlyFullAccess } from '../../../../packages/kybern-client/src/permissionModes.ts'
import { findModel, modelQualifier, selectorEffort, triggerTraits } from '../../../../packages/kybern-client/src/models.ts'
import type {
  PermissionMode,
  ProviderInstance,
  Schedule,
  ScheduleDraft,
  ScheduleMachine,
  ScheduleRun,
  ScheduleTiming,
} from '../../../../packages/kybern-client/src/types.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { ensureLoaded, loadProviders, useComposer } from '../composer/store.ts'
import { accountLead, ModelPicker, ModelTriggerLabel } from '../composer/ModelPicker.tsx'
import { PermissionPicker } from '../composer/PermissionPicker.tsx'
import { ProjectPickChip } from '../composer/Tray.tsx'
import { CheckMark, PickerItem, PickerMenu } from '../composer/Menu.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine, useMachines } from '../machines/index.ts'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { InspectorRow } from '../kit/Inspector.tsx'
import { problemLine } from '../problems/describe.ts'
import { openThread } from '../nav/history.ts'
import { N } from '../nav/glyphs.ts'
import { getClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { fullWhen, outcomeLabel, whenLabel } from './format.ts'
import { createSchedule, loadRuns, saveSchedule, scheduleState, useSchedules } from './store.ts'

type Kind = ScheduleTiming['kind']
const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function pad(n: number) {
  return String(n).padStart(2, '0')
}

/** Local `YYYY-MM-DD` and `HH:MM` of an instant. */
function localParts(iso: string) {
  const at = new Date(iso)
  return { date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`, time: `${pad(at.getHours())}:${pad(at.getMinutes())}` }
}

/** The timing a kind starts with when the person switches to it, carrying the time of day over. */
function timingFor(kind: Kind, from: ScheduleTiming): ScheduleTiming {
  const time = from.kind === 'daily' || from.kind === 'weekly' ? from.time : '09:00'
  switch (kind) {
    case 'once': {
      const at = new Date(Date.now() + 3_600_000)
      at.setMinutes(0, 0, 0)
      return { kind: 'once', at: at.toISOString() }
    }
    case 'every_hours':
      return { kind: 'every_hours', hours: 4, from: new Date().toISOString() }
    case 'daily':
      return { kind: 'daily', time }
    case 'weekly':
      return { kind: 'weekly', days: [1, 2, 3, 4, 5], time }
    case 'cron':
      return { kind: 'cron', expr: from.kind === 'cron' ? from.expr : `0 ${Number(time.slice(0, 2))} * * 1-5` }
  }
}

/** T3 Code's rule as the default: clock times skip what was missed, intervals and one-time runs catch up once. */
function missedDefault(kind: Kind): ScheduleDraft['missed'] {
  return kind === 'daily' || kind === 'weekly' || kind === 'cron' ? 'skip' : 'run_once'
}

function firstLine(text: string) {
  return text.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 120) ?? ''
}

function draftOf(schedule: Schedule): ScheduleDraft {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    project_id: schedule.project_id,
    provider: schedule.provider,
    model: schedule.model ?? null,
    effort: schedule.effort ?? null,
    permission_mode: schedule.permission_mode ?? null,
    machine: schedule.machine,
    timing: schedule.timing,
    time_zone: schedule.time_zone,
    thread_policy: schedule.thread_policy,
    missed: schedule.missed,
    enabled: schedule.enabled,
  }
}

export function ScheduleEditor({ schedule }: { schedule: Schedule | null }) {
  const t = useTheme()
  const creating = useSchedules((s) => s.creating)
  const timeZone = useSchedules((s) => s.timeZone)
  const projects = useApp((s) => s.projects).filter((p) => p.id !== '00000000-0000-0000-0000-000000000000')
  const connection = useApp((s) => s.status)
  const providers = useComposer((s) => s.providers)
  const settings = useComposer((s) => s.settings)
  const accounts = useComposer((s) => s.accounts)
  const loading = useComposer((s) => s.providersLoading)
  // ACP agents are accounts of one machine, which a schedule's harness picker (instance `default`) can't name.
  const available = useMemo(() => providers.filter((p) => p.available && p.kind !== 'acp'), [providers])
  useEffect(() => {
    if (connection === 'open') ensureLoaded()
  }, [connection])

  const initial = (): ScheduleDraft => {
    if (schedule) return draftOf(schedule)
    const fallback = available.find((p) => p.kind === settings?.default_provider) ?? available[0]
    const timing: ScheduleTiming = { kind: 'daily', time: '09:00' }
    const projectId = creating?.projectId ?? projects[0]?.id ?? ''
    return {
      name: '',
      prompt: creating?.prompt ?? '',
      project_id: projectId,
      provider: { kind: fallback?.kind ?? 'claude-code', instance: 'default' },
      model: null,
      effort: null,
      permission_mode: settings?.default_permission_mode ?? 'supervised',
      machine: { kind: 'home' },
      timing,
      time_zone: scheduleState().timeZone,
      thread_policy: 'new_each',
      missed: missedDefault(timing.kind),
      enabled: true,
    }
  }
  const [draft, setDraft] = useState<ScheduleDraft>(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const saved = schedule ? draftOf(schedule) : null
  const dirty = !saved || JSON.stringify(saved) !== JSON.stringify(draft)
  // A schedule saved elsewhere (or a run that moved it on) replaces an unchanged form.
  useEffect(() => {
    if (schedule && !dirty) setDraft(draftOf(schedule))
  }, [schedule?.updated_at])
  // The first provider list may arrive after a new form opened: take its default agent.
  useEffect(() => {
    if (schedule || !available.length || available.some((p) => p.kind === draft.provider.kind)) return
    const fallback = available.find((p) => p.kind === settings?.default_provider) ?? available[0]!
    setDraft((d) => ({ ...d, provider: { kind: fallback.kind, instance: 'default' } }))
  }, [available.length])
  const patch = (next: Partial<ScheduleDraft>) => {
    setError('')
    setDraft((d) => ({ ...d, ...next }))
  }

  // ---- the timing preview: the next three times, or why the timing isn't valid ----
  const [preview, setPreview] = useState<{ times: string[]; error?: string | null } | null>(null)
  const timingKey = JSON.stringify([draft.timing, draft.time_zone])
  useEffect(() => {
    let live = true
    const handle = setTimeout(() => {
      void getClient()
        ?.call('schedules.preview', { timing: draft.timing, time_zone: draft.time_zone, count: 3 })
        .then((result) => { if (live) setPreview(result) })
        .catch(() => { if (live) setPreview(null) })
    }, draft.timing.kind === 'cron' ? 200 : 0)
    return () => { live = false; clearTimeout(handle) }
  }, [timingKey])

  // ---- the agent ----
  const status = available.find((p) => p.kind === draft.provider.kind)
  const models = status?.models ?? []
  const current = draft.model ? findModel(models, draft.model) : models.find((m) => m.is_default)
  const traits = triggerTraits(current, draft.model ?? undefined)
  const effortLabel = draft.effort ?? selectorEffort(current, draft.model ?? undefined) ?? current?.default_effort ?? null
  const account = draft.provider.instance !== 'default' ? accounts.find((a) => a.provider.kind === draft.provider.kind && a.provider.instance === draft.provider.instance) ?? null : null
  const permission: PermissionMode = onlyFullAccess(status ?? draft.provider.kind) ? 'full-access' : draft.permission_mode ?? 'supervised'

  const save = async () => {
    if (saving) return
    if (!draft.prompt.trim()) return setError('Write the prompt the agent should run.')
    if (!draft.project_id) return setError('Choose a project for this schedule.')
    setSaving(true)
    setError('')
    try {
      const body = { ...draft, permission_mode: permission }
      if (schedule) await saveSchedule(schedule.id, body)
      else await createSchedule(body)
    } catch (e) {
      setError(problemLine(e, { action: schedule ? 'save the schedule' : 'create the schedule' }))
    } finally {
      setSaving(false)
    }
  }

  const section = (title: string) => (
    <div style={{ paddingTop: 28, paddingBottom: 6 }}>
      <Label color={t.text} size={13} lineHeight={19.5} weight={600}>{title}</Label>
    </div>
  )
  const timingError = preview?.error ?? null
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <textarea
        testId="schedule-name"
        aria-label="Name"
        placeholder={firstLine(draft.prompt) || 'Schedule name'}
        value={draft.name}
        minRows={1}
        maxRows={3}
        onChange={(e) => patch({ name: (e.value ?? '').replace(/\n/g, '') })}
        theme={{ text: t.text, caret: t.text }}
        style={{ width: '100%', padding: 0, fontSize: 28, lineHeight: 34, fontWeight: 650, color: t.text, backgroundColor: 'transparent' }}
      />
      <div style={{ paddingTop: 14 }}>
        <TextArea testId="schedule-prompt" label="Prompt" placeholder="Check last night’s CI runs and open an issue for each new failure" value={draft.prompt} onChange={(prompt) => patch({ prompt })} minRows={4} maxRows={14} size="lg" />
      </div>

      {section('When')}
      <Segmented
        testId="schedule-kind"
        tone="neutral"
        aria-label="When"
        value={draft.timing.kind}
        onChange={(value) => {
          const kind = value as Kind
          patch({ timing: timingFor(kind, draft.timing), ...(schedule ? {} : { missed: missedDefault(kind) }) })
        }}
        options={[
          { value: 'once', label: 'Once' },
          { value: 'every_hours', label: 'Hourly' },
          { value: 'daily', label: 'Daily' },
          { value: 'weekly', label: 'Weekly' },
          { value: 'cron', label: 'Cron' },
        ]}
      />
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, paddingTop: 12 }}>
        <TimingControls timing={draft.timing} invalid={!!timingError} onChange={(timing) => patch({ timing })} />
      </div>
      <div testId="schedule-preview" style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 8, minHeight: 20 }}>
        {timingError ? (
          <Label color={t.red} size={12} lineHeight={16}>{timingError}</Label>
        ) : preview && preview.times.length > 0 ? (
          <Label color={t.textSecondary} size={12} lineHeight={16}>{`Next: ${preview.times.map((time) => whenLabel(time)).join(' · ')}`}</Label>
        ) : preview ? (
          <Label color={t.textSecondary} size={12} lineHeight={16}>That time has passed. Pick one in the future.</Label>
        ) : null}
        {draft.timing.kind !== 'every_hours' && draft.timing.kind !== 'once' && (draft.time_zone || timeZone) && (
          <Label color={t.textTertiary} size={12} lineHeight={16}>{`Times in ${draft.time_zone || timeZone}`}</Label>
        )}
      </div>

      {section('Agent')}
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        <ProjectPickChip projectId={draft.project_id || null} projects={projects} onPick={(project_id) => patch({ project_id })} />
        <MachineChip value={draft.machine} onChange={(machine) => patch({ machine })} />
        <ModelPicker
          provider={draft.provider}
          providers={available}
          model={draft.model}
          effort={draft.effort}
          canPickModel
          canPickProvider
          canReload={!!status?.available && status.supports_model_switch}
          loading={loading}
          busy={false}
          accounts={accounts}
          accountInstance={draft.provider.instance}
          onAccountChange={async (instance) => { patch({ provider: { ...draft.provider, instance: instance ?? 'default' } }); return true }}
          onModelChange={async (model, effort) => { patch({ model: model || null, effort: effort ?? null }); return true }}
          onEffortChange={async (effort) => { patch({ effort }); return true }}
          onProviderChange={async (provider: ProviderInstance, choice) => { patch({ provider, model: choice?.model ?? null, effort: choice?.effort ?? null }); return true }}
          onReload={() => void loadProviders(true, draft.project_id || undefined)}
          side="bottom"
          lead={accountLead(draft.provider.kind, account)}
          label={() => (
            <ModelTriggerLabel
              account={account}
              model={current?.display_name ?? draft.model ?? PROVIDER_LABEL[draft.provider.kind]}
              qualifier={modelQualifier(models, current)}
              fast={traits.fast}
              effort={effortLabel ? formatEffort(effortLabel) : null}
              traits={traits.labels}
            />
          )}
        />
        <PermissionPicker mode={permission} kind={draft.provider.kind} status={status} onChange={(mode) => patch({ permission_mode: mode })} />
      </div>

      {section('Each run')}
      <InspectorRow label="Thread" labelWidth={104}>
        <Segmented
          testId="schedule-thread"
          size="sm"
          tone="neutral"
          aria-label="Thread"
          value={draft.thread_policy}
          onChange={(value) => patch({ thread_policy: value as ScheduleDraft['thread_policy'] })}
          options={[{ value: 'new_each', label: 'New thread' }, { value: 'continue', label: 'Keep one thread' }]}
        />
      </InspectorRow>
      <InspectorRow label="Missed runs" labelWidth={104}>
        <Segmented
          testId="schedule-missed"
          size="sm"
          tone="neutral"
          aria-label="Missed runs"
          value={draft.missed}
          onChange={(value) => patch({ missed: value as ScheduleDraft['missed'] })}
          options={[{ value: 'run_once', label: 'Run once when back' }, { value: 'skip', label: 'Skip' }]}
        />
      </InspectorRow>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 24 }}>
        <Button testId="schedule-save" variant="primary" busy={saving} disabled={!dirty || !!timingError} onClick={() => void save()}>
          {schedule ? 'Save changes' : 'Create schedule'}
        </Button>
        {schedule && dirty && <Button testId="schedule-revert" variant="ghost" onClick={() => { setError(''); setDraft(draftOf(schedule)) }}>Discard changes</Button>}
      </div>
      {error && <div style={{ paddingTop: 8 }}><Label color={t.red} size={12} lineHeight={16}>{error}</Label></div>}

      {schedule && <PastRuns schedule={schedule} />}
    </div>
  )
}

function TimingControls({ timing, invalid, onChange }: { timing: ScheduleTiming; invalid: boolean; onChange: (timing: ScheduleTiming) => void }) {
  const t = useTheme()
  switch (timing.kind) {
    case 'once': {
      const parts = localParts(timing.at)
      const set = (date: string, time: string) => {
        const at = new Date(`${date}T${time}:00`)
        if (!Number.isNaN(at.getTime())) onChange({ kind: 'once', at: at.toISOString() })
      }
      return (
        <>
          <DateField value={parts.date} onCommit={(date) => set(date, parts.time)} />
          <TimeField value={parts.time} onCommit={(time) => set(parts.date, time)} />
        </>
      )
    }
    case 'every_hours':
      return (
        <>
          <Label color={t.textSecondary} size={13}>Every</Label>
          <NumberField testId="schedule-hours" label="Hours" value={timing.hours} min={1} max={168} unit="h" onCommit={(hours) => onChange({ ...timing, hours })} />
        </>
      )
    case 'daily':
      return <TimeField value={timing.time} onCommit={(time) => onChange({ ...timing, time })} />
    case 'weekly':
      return (
        <>
          <div style={{ display: 'flex', gap: 4 }}>
            {DAYS.map((letter, day) => {
              const on = timing.days.includes(day)
              return (
                <PickerChip
                  key={day}
                  testId={`schedule-day-${day}`}
                  square
                  neutral
                  chevron={false}
                  selected={on}
                  label={DAY_NAMES[day]}
                  onClick={() => {
                    const days = on ? timing.days.filter((d) => d !== day) : [...timing.days, day].sort()
                    onChange({ ...timing, days })
                  }}
                >
                  {letter}
                </PickerChip>
              )
            })}
          </div>
          <TimeField value={timing.time} onCommit={(time) => onChange({ ...timing, time })} />
        </>
      )
    case 'cron':
      return (
        <TextField
          testId="schedule-cron"
          label="Cron line"
          mono
          width={240}
          invalid={invalid}
          placeholder="30 9 * * 1-5"
          value={timing.expr}
          onChange={(expr) => onChange({ kind: 'cron', expr })}
        />
      )
  }
}

/** 24-hour `HH:MM`, committed when it parses. */
function TimeField({ value, onCommit }: { value: string; onCommit: (time: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const parse = (next: string) => {
    const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(next.trim())
    return match ? `${match[1]!.padStart(2, '0')}:${match[2]}` : null
  }
  return (
    <TextField
      testId="schedule-time"
      label="Time"
      mono
      width={80}
      invalid={!parse(text)}
      placeholder="09:00"
      value={text}
      onChange={(next) => {
        setText(next)
        const time = parse(next)
        if (time) onCommit(time)
      }}
    />
  )
}

/** `YYYY-MM-DD`, committed when it parses. */
function DateField({ value, onCommit }: { value: string; onCommit: (date: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(new Date(`${text}T00:00:00`).getTime())
  return (
    <TextField
      testId="schedule-date"
      label="Date"
      width={128}
      invalid={!valid}
      placeholder="2026-12-01"
      value={text}
      onChange={(next) => {
        setText(next)
        if (/^\d{4}-\d{2}-\d{2}$/.test(next) && !Number.isNaN(new Date(`${next}T00:00:00`).getTime())) onCommit(next)
      }}
    />
  )
}

/** Where a run starts: this computer, one machine of the network, or any online machine with the project. */
function MachineChip({ value, onChange }: { value: ScheduleMachine; onChange: (machine: ScheduleMachine) => void }) {
  const t = useTheme()
  const rows = useMachines()
  const local = rows.find((row) => row.isLocal)
  const others = rows.filter((row) => !row.isLocal && row.member)
  if (!others.length && value.kind === 'home') return null
  const fixed = value.kind === 'fixed' ? rows.find((row) => row.machineId === value.machine_id) : undefined
  const label = value.kind === 'any' ? 'Any online machine' : value.kind === 'fixed' ? (fixed?.name ?? value.name) : (local?.name ?? 'This computer')
  const item = (id: string, name: string, detail: string, checked: boolean, pick: () => void, badge?: string) => (
    <PickerItem key={id} id={id} testId={`schedule-machine-${id}`} onSelect={pick} style={{ minHeight: 40, paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexGrow: 1, minWidth: 0 }}>
        {badge ? <MachineBadge glyph={glyphOfMachine(badge)} size={18} /> : <div style={{ width: 18 }} />}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexShrink: 1 }}>
          <Label color={t.text} weight={500} lineHeight={17.5} truncate>{name}</Label>
          <Label color={t.textSecondary} size={12} lineHeight={16} truncate>{detail}</Label>
        </div>
      </div>
      <CheckMark color={t.text} visible={checked} />
    </PickerItem>
  )
  return (
    <PickerMenu
      testId="schedule-machine"
      side="bottom"
      align="start"
      width={304}
      padding={6}
      gap={2}
      trigger={(open) => (
        <PickerChip bare truncate open={open} label={`Run on ${label}`} icon={value.kind === 'any' ? N.globe : undefined} lead={value.kind !== 'any' ? <MachineBadge glyph={glyphOfMachine(fixed?.machineId ?? local?.machineId ?? '')} size={16} /> : undefined}>
          {label}
        </PickerChip>
      )}
    >
      {item('home', local ? `${local.name} (this computer)` : 'This computer', 'Always runs here', value.kind === 'home', () => onChange({ kind: 'home' }), local?.machineId)}
      {others.map((row) =>
        item(row.machineId, row.name, row.offline ? 'Offline now · runs are skipped while it’s away' : 'Always runs there', value.kind === 'fixed' && value.machine_id === row.machineId, () => onChange({ kind: 'fixed', machine_id: row.machineId, name: row.name }), row.machineId),
      )}
      {item('any', 'Any online machine', 'This computer first, else one that has the project', value.kind === 'any', () => onChange({ kind: 'any' }))}
    </PickerMenu>
  )
}

function PastRuns({ schedule }: { schedule: Schedule }) {
  const t = useTheme()
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null)
  const [error, setError] = useState('')
  // Every change to the schedule (a run started or finished) reads the runs again.
  useEffect(() => {
    let live = true
    loadRuns(schedule.id)
      .then((next) => { if (live) { setRuns(next); setError('') } })
      .catch((e) => { if (live) setError(problemLine(e, { action: 'load the past runs' })) })
    return () => { live = false }
  }, [schedule.id, schedule.last_run?.id, schedule.last_run?.outcome])
  return (
    <div testId="schedule-runs" style={{ display: 'flex', flexDirection: 'column', paddingTop: 36 }}>
      <div style={{ paddingBottom: 6 }}>
        <Label color={t.text} size={13} lineHeight={19.5} weight={600}>Past runs</Label>
      </div>
      {error && <Label color={t.red} size={12}>{error}</Label>}
      {runs && runs.length === 0 && <Label color={t.textSecondary} size={13} lineHeight={19.5}>{schedule.next_run_at && schedule.enabled ? `No runs yet. Next: ${whenLabel(schedule.next_run_at)}` : 'No runs yet.'}</Label>}
      {runs?.map((run) => (
        <div key={run.id} testId={`schedule-run-${run.id}`} style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 40, paddingTop: 6, paddingBottom: 6 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
            <Label color={run.outcome === 'failed' ? t.red : t.text} size={13} lineHeight={18}>{outcomeLabel(run)}</Label>
            <Label color={t.textTertiary} size={12} lineHeight={16} truncate>
              {[fullWhen(run.started_at), run.machine_name, run.reason].filter(Boolean).join(' · ')}
            </Label>
          </div>
          {run.thread_id && run.outcome === 'started' && (
            <Button testId={`schedule-run-open-${run.id}`} variant="ghost" size="sm" onClick={() => openThread(run.thread_id!, run.machine_id || undefined)}>Open thread</Button>
          )}
        </div>
      ))}
    </div>
  )
}
