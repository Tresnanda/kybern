// A schedule's page (#297): what it asks, when it runs, where, and which agent runs it, then one sentence saying what will
// happen and one button to save. The rest (how runs use threads, what happens to a run that can't start on time, permissions,
// a cron line) is under More options. An existing schedule leads with that sentence, a fix for a failed last run, and ends
// with its past runs. The agent row reuses the new chat's model picker (`composer/ModelPicker.tsx`), so a schedule is set up
// the way a chat is started.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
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
import { Switch } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { TimePicker } from '../kit/TimePicker.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Collapse } from '../motion/kit.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Icon, ICONS } from '../icons.tsx'
import { problemLine } from '../problems/describe.ts'
import { openThread } from '../nav/history.ts'
import { N } from '../nav/glyphs.ts'
import { getClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { clockLabel, fullWhen, outcomeLabel, PRESETS, presetOf, summarySentence, type Preset } from './format.ts'
import { createSchedule, loadRuns, runScheduleNow, saveSchedule, scheduleState, useSchedules } from './store.ts'

type Kind = ScheduleTiming['kind']
const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** One label column for every form row, More options included (the longest is "Use a cron line"). */
const LABEL_WIDTH = 112

function pad(n: number) {
  return String(n).padStart(2, '0')
}

/** Local `YYYY-MM-DD` and `HH:MM` of an instant. */
function localParts(iso: string) {
  const at = new Date(iso)
  return { date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`, time: `${pad(at.getHours())}:${pad(at.getMinutes())}` }
}

/** The time of day a timing runs at, for carrying it over to another choice. */
function timeOf(timing: ScheduleTiming): string {
  if (timing.kind === 'daily' || timing.kind === 'weekly') return timing.time
  if (timing.kind === 'once') return localParts(timing.at).time
  return '09:00'
}

/** The timing a When choice starts with, carrying the time of day over. */
function timingFor(preset: Preset, from: ScheduleTiming): ScheduleTiming {
  const time = timeOf(from)
  switch (preset) {
    case 'once': {
      const at = new Date(Date.now() + 86_400_000)
      const [hour, minute] = time.split(':').map(Number)
      at.setHours(hour ?? 9, minute ?? 0, 0, 0)
      return { kind: 'once', at: at.toISOString() }
    }
    case 'every_hours':
      return { kind: 'every_hours', hours: from.kind === 'every_hours' ? from.hours : 1, from: new Date().toISOString() }
    case 'daily':
      return { kind: 'daily', time }
    case 'weekdays':
      return { kind: 'weekly', days: [1, 2, 3, 4, 5], time }
    case 'days':
      return { kind: 'weekly', days: from.kind === 'weekly' ? from.days : [1], time }
    case 'cron':
      return { kind: 'cron', expr: from.kind === 'cron' ? from.expr : `${Number(time.slice(3, 5))} ${Number(time.slice(0, 2))} * * 1-5` }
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
  const machines = useMachines()
  // ACP agents are accounts of one machine, which a schedule's harness picker (instance `default`) can't name.
  const available = useMemo(() => providers.filter((p) => p.available && p.kind !== 'acp'), [providers])
  useEffect(() => {
    if (connection === 'open') ensureLoaded()
  }, [connection])

  const initial = (): ScheduleDraft => {
    if (schedule) return draftOf(schedule)
    const fallback = available.find((p) => p.kind === settings?.default_provider) ?? available[0]
    const timing: ScheduleTiming = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }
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
  // "Certain days" and "Every weekday" are both weekly timings: the choice stays what was picked, even on Monday to Friday.
  const [preset, setPreset] = useState<Preset>(() => presetOf(draft.timing))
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
  const choose = (next: Preset) => {
    setPreset(next)
    const timing = timingFor(next, draft.timing)
    patch({ timing, ...(schedule ? {} : { missed: missedDefault(timing.kind) }) })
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
    if (!draft.prompt.trim()) return setError('Write what the agent should do each time.')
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

  // ---- the sentence ----
  const timingError = preview?.error ?? null
  const fixed = draft.machine.kind === 'fixed' ? machines.find((row) => row.machineId === (draft.machine as { machine_id: string }).machine_id) : undefined
  const machineName = draft.machine.kind === 'fixed' ? (fixed?.name ?? draft.machine.name) : 'this computer'
  const projectName = projects.find((p) => p.id === draft.project_id)?.name
  const next = dirty || !schedule ? (preview?.times[0] ?? null) : (schedule.next_run_at ?? null)
  const sentence = timingError ? '' : summarySentence({ draft, machine: machineName, projectName, next, creating: !schedule })
  const summary = sentence ? (
    <div testId="schedule-summary" style={{ paddingTop: schedule ? 8 : 20 }}>
      <Label color={schedule ? t.textSecondary : t.text} size={14} lineHeight={21}>{sentence}</Label>
    </div>
  ) : null
  const lastFailed = schedule?.last_run?.outcome === 'failed' ? schedule.last_run : null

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
      {schedule && summary}
      {lastFailed && (
        <div style={{ paddingTop: 16 }}>
          {lastFailed.thread_id ? (
            <ProblemRow
              testId="schedule-last-failed"
              tone="danger"
              title="The last run failed"
              body={lastFailed.reason ?? 'Open its thread to see why.'}
              primary={{ label: 'Open thread', onClick: () => openThread(lastFailed.thread_id!, lastFailed.machine_id || undefined) }}
              secondary={{ label: 'Try again', onClick: () => void runScheduleNow(schedule!) }}
            />
          ) : (
            <ProblemRow
              testId="schedule-last-failed"
              tone="danger"
              title="The last run didn’t start"
              body={lastFailed.reason ? `${lastFailed.reason.replace(/\.$/, '')}. Fix that, then try again.` : 'Try again, or check the agent and the computer it runs on.'}
              primary={{ label: 'Try again', onClick: () => void runScheduleNow(schedule!) }}
            />
          )}
        </div>
      )}

      <div style={{ paddingTop: schedule ? 24 : 18, paddingBottom: 6 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18} weight={500}>What should the agent do each time?</Label>
      </div>
      <TextArea testId="schedule-prompt" label="What should the agent do each time?" placeholder="Check last night’s CI runs and open an issue for each new failure" value={draft.prompt} onChange={(prompt) => patch({ prompt })} minRows={3} maxRows={14} size="lg" />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 18 }}>
        <FormRow label="When" testId="schedule-when">
          {preset === 'cron' ? (
            <TextField testId="schedule-cron" label="Cron line" mono width={200} invalid={!!timingError} placeholder="30 9 * * 1-5" value={draft.timing.kind === 'cron' ? draft.timing.expr : ''} onChange={(expr) => patch({ timing: { kind: 'cron', expr } })} />
          ) : (
            <>
              <MenuChip testId="schedule-preset" label="When" value={preset} options={PRESETS} shown={preset === 'every_hours' ? 'Every' : undefined} onChange={(value) => choose(value as Preset)} />
              <TimingControls timing={draft.timing} onChange={(timing) => patch({ timing })} />
            </>
          )}
        </FormRow>
        {preset === 'days' && draft.timing.kind === 'weekly' && (
          <FormRow label="">
            <DayChips timing={draft.timing} onChange={(timing) => patch({ timing })} />
          </FormRow>
        )}
        {(timingError || preset === 'cron' || (preview && preview.times.length === 0)) && (
          <FormRow label="">
            <div testId="schedule-preview" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {timingError ? (
                <Label color={t.red} size={12} lineHeight={16}>{timingError}</Label>
              ) : preview && preview.times.length === 0 ? (
                <Label color={t.red} size={12} lineHeight={16}>That time has passed. Pick one in the future.</Label>
              ) : preview ? (
                <Label color={t.textSecondary} size={12} lineHeight={16}>{`Next: ${preview.times.map((time) => fullWhen(time)).join(' · ')}`}</Label>
              ) : null}
            </div>
          </FormRow>
        )}
        <FormRow label="Runs on" testId="schedule-runs-on">
          <MachinePicker value={draft.machine} projectName={projectName} onChange={(machine) => patch({ machine })} />
        </FormRow>
        <FormRow label="Project">
          <ProjectPickChip projectId={draft.project_id || null} projects={projects} onPick={(project_id) => patch({ project_id })} />
        </FormRow>
        <FormRow label="Agent">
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
        </FormRow>
      </div>

      {!schedule && summary}

      <MoreOptions open={preset === 'cron' || undefined}>
        <FormRow label="Each run">
          <MenuChip
            testId="schedule-thread"
            label="Each run"
            value={draft.thread_policy}
            onChange={(value) => patch({ thread_policy: value as ScheduleDraft['thread_policy'] })}
            options={[
              { value: 'new_each', label: 'Starts a new thread', detail: 'Each run is its own thread you can open.' },
              { value: 'continue', label: 'Adds to one thread', detail: 'Every run continues the same conversation.' },
              { value: 'fresh_session', label: 'Adds to one thread, new session', detail: 'Every run starts fresh, without the earlier runs’ context.' },
            ]}
          />
        </FormRow>
        <FormRow label="If it can’t run">
          <MenuChip
            testId="schedule-missed"
            label="If it can’t run"
            value={draft.missed}
            onChange={(value) => patch({ missed: value as ScheduleDraft['missed'] })}
            options={[
              { value: 'run_once', label: 'Run once when possible', detail: 'Runs missed while this computer was off become one late run.' },
              { value: 'skip', label: 'Skip that run', detail: 'Wait for the next time instead.' },
            ]}
          />
        </FormRow>
        <FormRow label="Permissions">
          <PermissionPicker mode={permission} kind={draft.provider.kind} status={status} onChange={(mode) => patch({ permission_mode: mode })} />
        </FormRow>
        {(draft.time_zone || timeZone) && draft.timing.kind !== 'every_hours' && (
          <FormRow label="Time zone">
            <Label color={t.textSecondary} size={13} lineHeight={18}>{draft.time_zone || timeZone}</Label>
          </FormRow>
        )}
        <FormRow label="Use a cron line">
          <Switch
            aria-label="Use a cron line"
            testId="schedule-use-cron"
            checked={preset === 'cron'}
            onCheckedChange={(on) => choose(on ? 'cron' : presetOf(timingFor('weekdays', draft.timing)))}
          />
          <Label color={t.textTertiary} size={12} lineHeight={16}>For timings the choices above can’t express.</Label>
        </FormRow>
      </MoreOptions>

      {(!schedule || dirty) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 22 }}>
          <Button testId="schedule-save" variant="primary" busy={saving} disabled={!dirty || !!timingError} onClick={() => void save()}>
            {schedule ? 'Save changes' : 'Create schedule'}
          </Button>
          {schedule && <Button testId="schedule-revert" variant="ghost" onClick={() => { setError(''); setDraft(draftOf(schedule)); setPreset(presetOf(schedule.timing)) }}>Discard changes</Button>}
        </div>
      )}
      {error && <div style={{ paddingTop: 8 }}><Label color={t.red} size={12} lineHeight={16}>{error}</Label></div>}

      {schedule && <PastRuns schedule={schedule} />}
    </div>
  )
}

/** A form row: its label in the shared column, the controls after it. */
function FormRow({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'flex-start', minWidth: 0, minHeight: 32 }}>
      <div style={{ width: LABEL_WIDTH, flexShrink: 0, paddingTop: 6 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18}>{label}</Label>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, flexGrow: 1, flexShrink: 1, minHeight: 30 }}>{children}</div>
    </div>
  )
}

/** "› More options": closed by default, open while a cron line is in use. */
function MoreOptions({ open: forced, children }: { open?: boolean; children: ReactNode }) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const shown = open || !!forced
  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 18 }}>
      <div
        testId="schedule-more-options"
        role="button"
        tabIndex={0}
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOpen(!shown) }}
        style={{ display: 'flex', alignItems: 'center', gap: 6, alignSelf: 'flex-start', height: 28, paddingLeft: 4, paddingRight: 8, marginLeft: -4, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}
      >
        <Chevron open={shown} size={12} color={t.textSecondary} />
        <Label color={t.textSecondary} size={13} lineHeight={18} weight={500}>More options</Label>
      </div>
      <Collapse open={shown}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}>{children}</div>
      </Collapse>
    </div>
  )
}

/** A chip that opens a menu of choices, each with an optional line explaining it. */
/** `shown` replaces the chip's text when the choice reads on into the control after it ("Every [4] hours"). */
function MenuChip({ value, options, onChange, label, testId, shown }: { value: string; options: readonly { value: string; label: string; detail?: string }[]; onChange: (value: string) => void; label: string; testId?: string; shown?: string }) {
  const t = useTheme()
  const current = options.find((option) => option.value === value)
  const detailed = options.some((option) => option.detail)
  return (
    <PickerMenu
      testId={testId}
      side="bottom"
      align="start"
      width={detailed ? 300 : undefined}
      minWidth={200}
      padding={6}
      gap={2}
      trigger={(open) => <PickerChip open={open} label={label}>{shown ?? current?.label ?? value}</PickerChip>}
    >
      {options.map((option) => (
        <PickerItem key={option.value} id={option.value} testId={testId && `${testId}-${option.value}`} onSelect={() => onChange(option.value)} style={detailed ? { minHeight: 40, paddingTop: 4, paddingBottom: 4, paddingLeft: 10, paddingRight: 10 } : { minHeight: 30, paddingLeft: 10, paddingRight: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Label color={t.text} size={13} lineHeight={18}>{option.label}</Label>
            {option.detail && <Label color={t.textSecondary} size={12} lineHeight={16}>{option.detail}</Label>}
          </div>
          <CheckMark color={t.text} visible={option.value === value} />
        </PickerItem>
      ))}
    </PickerMenu>
  )
}

/** What a When choice needs besides itself: the time, the days, the hours, or the date. */
function TimingControls({ timing, onChange }: { timing: ScheduleTiming; onChange: (timing: ScheduleTiming) => void }) {
  const t = useTheme()
  const at = <Label color={t.textSecondary} size={13} lineHeight={18}>at</Label>
  switch (timing.kind) {
    case 'once': {
      const parts = localParts(timing.at)
      const set = (date: string, time: string) => {
        const next = new Date(`${date}T${time}:00`)
        if (!Number.isNaN(next.getTime())) onChange({ kind: 'once', at: next.toISOString() })
      }
      return (
        <>
          <Label color={t.textSecondary} size={13} lineHeight={18}>on</Label>
          <DateField value={parts.date} onCommit={(date) => set(date, parts.time)} />
          {at}
          <TimeChip value={parts.time} onChange={(time) => set(parts.date, time)} />
        </>
      )
    }
    case 'every_hours':
      return (
        <>
          <NumberField testId="schedule-hours" label="Hours between runs" value={timing.hours} min={1} max={168} unit={timing.hours === 1 ? 'hour' : 'hours'} onCommit={(hours) => onChange({ ...timing, hours })} />
        </>
      )
    case 'daily':
      return <>{at}<TimeChip value={timing.time} onChange={(time) => onChange({ ...timing, time })} /></>
    case 'weekly':
      return <>{at}<TimeChip value={timing.time} onChange={(time) => onChange({ ...timing, time })} /></>
    case 'cron':
      return null
  }
}

/** The day chips "Certain days of the week" shows, on their own line under When. */
function DayChips({ timing, onChange }: { timing: Extract<ScheduleTiming, { kind: 'weekly' }>; onChange: (timing: ScheduleTiming) => void }) {
  return (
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
  )
}

/** The time of day as a chip ("9:00 AM") that opens the kit time picker on the chosen hour and minute. */
function TimeChip({ value, onChange }: { value: string; onChange: (time: string) => void }) {
  return (
    <PickerMenu testId="schedule-time" side="bottom" align="start" padding={6} minWidth={0} trigger={(open) => <PickerChip open={open} label={`Time, ${clockLabel(value)}`}>{clockLabel(value)}</PickerChip>}>
      <TimePicker testId="schedule-time-picker" value={value} onChange={onChange} width={168} />
    </PickerMenu>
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
      width={120}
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

/**
 * Where a run starts: this computer, one machine of the network, or any online machine with the project. Always shown; with
 * no other machine it says this computer runs it and how to add another.
 */
function MachinePicker({ value, projectName, onChange }: { value: ScheduleMachine; projectName?: string; onChange: (machine: ScheduleMachine) => void }) {
  const t = useTheme()
  const rows = useMachines()
  const local = rows.find((row) => row.isLocal)
  const others = rows.filter((row) => !row.isLocal && row.member)
  const fixed = value.kind === 'fixed' ? rows.find((row) => row.machineId === value.machine_id) : undefined
  if (!others.length && value.kind === 'home') {
    const openMachines = () => void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('machines'))
    return (
      <div testId="schedule-machine-single" style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 30, paddingLeft: 2 }}>
          <MachineBadge glyph={glyphOfMachine(local?.machineId ?? '')} size={16} />
          <Label color={t.text} size={13} lineHeight={18} weight={500}>This computer</Label>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, paddingLeft: 2 }}>
          <Label color={t.textTertiary} size={12} lineHeight={16}>To run schedules on another computer, add it first.</Label>
          <Button testId="schedule-add-machine" variant="ghost" accent size="sm" onClick={openMachines}>Add a computer</Button>
        </div>
      </div>
    )
  }
  const label = value.kind === 'any' ? 'Any computer that’s online' : value.kind === 'fixed' ? (fixed?.name ?? value.name) : 'This computer'
  const item = (id: string, name: string, detail: string, checked: boolean, pick: () => void, badge?: string) => (
    <PickerItem key={id} id={id} testId={`schedule-machine-${id}`} onSelect={pick} style={{ minHeight: 40, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flexGrow: 1, minWidth: 0 }}>
        {badge ? <MachineBadge glyph={glyphOfMachine(badge)} size={18} /> : <div style={{ display: 'flex', width: 18, height: 18, alignItems: 'center', justifyContent: 'center' }}><Icon source={N.globe} size={14} color={t.textSecondary} /></div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexShrink: 1 }}>
          <Label color={t.text} weight={500} size={13} lineHeight={18}>{name}</Label>
          <Label color={t.textSecondary} size={12} lineHeight={16}>{detail}</Label>
        </div>
      </div>
      <CheckMark color={t.text} visible={checked} />
    </PickerItem>
  )
  return (
    <>
      <PickerMenu
        testId="schedule-machine"
        side="bottom"
        align="start"
        width={320}
        padding={6}
        gap={2}
        trigger={(open) => (
          <PickerChip open={open} label={`Runs on ${label}`} icon={value.kind === 'any' ? N.globe : undefined} lead={value.kind !== 'any' ? <MachineBadge glyph={glyphOfMachine(fixed?.machineId ?? local?.machineId ?? '')} size={16} /> : undefined}>
            {label}
          </PickerChip>
        )}
      >
        {item('home', 'This computer', local ? `${local.name} · runs here` : 'Runs here', value.kind === 'home', () => onChange({ kind: 'home' }), local?.machineId)}
        {others.map((row) =>
          item(row.machineId, row.name, row.offline ? 'Offline now · runs are skipped while it’s away' : 'Online · runs there', value.kind === 'fixed' && value.machine_id === row.machineId, () => onChange({ kind: 'fixed', machine_id: row.machineId, name: row.name }), row.machineId),
        )}
        {item('any', 'Any computer that’s online', `This one first, else another that has ${projectName ?? 'the project'}`, value.kind === 'any', () => onChange({ kind: 'any' }))}
      </PickerMenu>
      {fixed?.offline && <Label color={t.textTertiary} size={12} lineHeight={16}>Offline now</Label>}
    </>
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
      <div style={{ paddingBottom: 8 }}>
        <Label color={t.text} size={14} lineHeight={20} weight={600}>Past runs</Label>
      </div>
      {error && <Label color={t.red} size={12}>{error}</Label>}
      {runs && runs.length === 0 && <Label color={t.textSecondary} size={13} lineHeight={19.5}>No runs yet.</Label>}
      {runs?.map((run) => {
        const glyph = run.outcome === 'started' ? { source: ICONS.check, color: t.green } : run.outcome === 'failed' ? { source: ICONS.failed, color: t.red } : run.outcome === 'skipped' ? null : { source: N.clock, color: t.textTertiary }
        return (
          <div key={run.id} testId={`schedule-run-${run.id}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minHeight: 40, paddingTop: 6, paddingBottom: 6 }}>
            <div style={{ display: 'flex', width: 16, height: 18, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{glyph ? <Icon source={glyph.source} size={14} color={glyph.color} /> : <div style={{ width: 9, height: 2, borderRadius: 1, backgroundColor: t.textTertiary }} />}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18}>{outcomeLabel(run)}</Label>
              <Label color={t.textTertiary} size={12} lineHeight={16}>
                {[fullWhen(run.started_at), run.reason ?? run.machine_name].filter(Boolean).join(' · ')}
              </Label>
            </div>
            {run.thread_id && (run.outcome === 'started' || run.outcome === 'failed') && (
              <Button testId={`schedule-run-open-${run.id}`} variant="ghost" size="sm" onClick={() => openThread(run.thread_id!, run.machine_id || undefined)}>Open thread</Button>
            )}
          </div>
        )
      })}
    </div>
  )
}

