// `kybern_schedule`'s card: an agent proposes a schedule and nothing exists until the reader answers. It is a tile, the name and
// the timing in words, the prompt in a quote block, and two chips (the computer, the model) with "More" for the rest. The name and
// the prompt are edited in place and the computer chip opens the machine picker; "Edit…" takes the proposal to the schedule
// editor, whose save approves this card with the edited draft (`schedules/ScheduleEditor.tsx`).
import { useEffect, useState } from 'react'
import type { ApprovalDecision, ApprovalRequest, ScheduleProposalInput } from '../../../../packages/kybern-client/src/types.ts'
import { sameScheduleMachine, scheduleChoiceLabel, scheduleComputerName, scheduleProposalAnswer, scheduleProposalModel, scheduleProposalProblem, scheduleProposalTiming, scheduleProposalZone, scheduleTimingWords, withScheduleComputer } from '../../../../packages/kybern-client/src/scheduleTools.ts'
import { findModel } from '../../../../packages/kybern-client/src/models.ts'
import { CheckMark, PickerItem, PickerMenu } from '../composer/Menu.tsx'
import { useComposer } from '../composer/store.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Collapse } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { isPrimary } from '../platform/keys.ts'
import { problemSentence } from '../problems/sentence.ts'
import { editProposal } from '../schedules/store.ts'
import { machineHub } from '../machines/index.ts'
import { machineOfThreadId } from '../state.ts'
import { T } from '../transcript/glyphs.ts'
import { Para } from '../transcript/kit.tsx'
import { respondApproval } from '../transcript/store.ts'
import { Label } from '../ui.tsx'
import { CardShell, KeyValueWell, useCardTokens } from './Card.tsx'
import { keyboardAnswer } from './Panel.tsx'

const key = (index: number) => String(index)

/** The first lines of a long prompt for the closed card; clicking it opens the whole text in the field. */
function promptPreview(prompt: string): string {
  const lines = prompt.split('\n').map((line) => line.trim()).filter(Boolean)
  const head = lines.slice(0, 3).join('\n')
  const cut = head.length > 260 ? `${head.slice(0, 260).trimEnd()}…` : head
  return lines.length > 3 && cut === head ? `${cut}…` : cut
}

/** The zone of this computer, to say so when the schedule runs by another. */
const viewerZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined } }

export function ScheduleProposalPanel({ approval, input, count }: { approval: ApprovalRequest; input: ScheduleProposalInput; count: number }) {
  const k = useCardTokens()
  const { t, c } = k
  const [draft, setDraft] = useState(input.draft)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [more, setMore] = useState(false)
  const [nameFocus, setNameFocus] = useState(false)
  const [editingPrompt, setEditingPrompt] = useState(false)
  const computers = input.computers ?? []
  const chosen = computers.findIndex((choice) => sameScheduleMachine(choice.machine, draft.machine))
  const problem = scheduleProposalProblem(draft)
  // A daemon that names the model already did; for an older one, the model's name from this window's catalog.
  const models = useComposer((s) => s.providers).find((p) => p.kind === draft.provider.kind)?.models
  const modelName = input.words.model_name ? null : findModel(models ?? [], draft.model)?.display_name
  const respond = async (decision: ApprovalDecision) => {
    if (busy) return
    setBusy(true); setError('')
    try { await respondApproval(approval.id, decision) } catch (e) { setError(problemSentence(e, { action: 'send your answer' })); setBusy(false) }
  }
  const approve = () => { if (!problem) void respond(scheduleProposalAnswer({ ...draft, name: draft.name.trim() })) }
  useEffect(() => addWindowKeyHandler((e) => {
    if (busy || problem || e.key !== 'enter' || !isPrimary(e.modifiers)) return false
    keyboardAnswer(); approve(); return true
  }), [busy, problem, draft])
  const openEditor = () => {
    editProposal(approval.id, approval.thread_id, draft, computers)
    goPage('schedules')
  }
  const zone = scheduleProposalZone(draft, viewerZone())
  const rows = [
    { key: 'Project', value: input.words.project },
    { key: 'Permissions', value: input.words.permissions },
    { key: 'Each run', value: input.words.each_run },
    { key: 'If it can’t run', value: input.words.if_missed },
    ...(zone ? [{ key: 'Time zone', value: zone }] : []),
  ].filter((row) => row.value)
  const computerName = scheduleComputerName(chosen >= 0 ? computers[chosen]!.label : input.words.computer)
  // "(this computer)" is the machine this window runs on, not the one whose daemon asked (a thread on another machine).
  const here = { askerIsHere: machineOfThreadId(approval.thread_id) === undefined, hereId: machineHub().localMachineId }
  const computerChip = (open: boolean) => (
    <PickerChip size="sm" icon={T.laptop} open={open} chevron={computers.length > 1} disabled={busy} label={`Computer: ${computerName}`} testId="schedule-proposal-computer" truncate maxWidth={240}>{computerName}</PickerChip>
  )
  // The quote block and the name are fields that read as text until they are hovered or focused.
  const quoteFill = c.ink(t.variant === 'light' ? 0.04 : 0.06)
  const ring = [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1.5, color: c.accent, inset: true }]
  return (
    <CardShell testId="schedule-proposal" stealFocus={false}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <div style={{ display: 'flex', width: 30, height: 30, alignItems: 'center', justifyContent: 'center', borderRadius: 8, flexShrink: 0, backgroundColor: c.acc(t.variant === 'light' ? 0.1 : 0.2) }}>
          <Icon source={N.clock} size={17} color={c.accentFg} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <TextField
            label="Schedule name" testId="schedule-proposal-name" bare value={draft.name} placeholder={input.words.name} disabled={busy}
            onFocus={() => setNameFocus(true)} onBlur={() => setNameFocus(false)}
            style={{ fontSize: 14, fontWeight: 600 }}
            shell={{ height: 22, marginLeft: -6, paddingLeft: 6, paddingRight: 6, borderRadius: 6, ...(nameFocus ? { boxShadow: ring } : { hover: { backgroundColor: c.ink(0.05) } }) }}
            onChange={(name) => { setError(''); setDraft((d) => ({ ...d, name })) }}
          />
          <Label color={t.textSecondary} size={12.5} lineHeight={18} truncate>{scheduleTimingWords(scheduleProposalTiming(input, draft))}</Label>
        </div>
        {count > 1 && <Label color={t.textTertiary} size={12}>{`1 of ${count}`}</Label>}
      </div>
      <div style={{ marginTop: 12 }}>
        {editingPrompt ? (
          <TextArea
            label="What the agent does each time" testId="schedule-proposal-prompt" bare autoFocus value={draft.prompt} disabled={busy} minRows={1} maxRows={8}
            onBlur={() => setEditingPrompt(false)}
            style={{ fontSize: 13, lineHeight: 19 }}
            shell={{ paddingLeft: 12, paddingRight: 12, paddingTop: 9, paddingBottom: 9, borderRadius: 10, backgroundColor: quoteFill, boxShadow: ring }}
            onChange={(prompt) => { setError(''); setDraft((d) => ({ ...d, prompt })) }}
          />
        ) : (
          <div
            testId="schedule-proposal-prompt" role="button" tabIndex={busy ? -1 : 0} aria-label="What the agent does each time. Edit"
            onClick={busy ? undefined : () => setEditingPrompt(true)}
            onKeyDown={(e) => { if (!busy && (e.key === 'enter' || e.key === 'space')) setEditingPrompt(true) }}
            style={{ display: 'flex', flexDirection: 'column', minWidth: 0, paddingLeft: 12, paddingRight: 12, paddingTop: 9, paddingBottom: 9, borderRadius: 10, backgroundColor: quoteFill, cursor: busy ? 'default' : 'text', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}
          >
            <Para color={draft.prompt ? t.text : t.textPlaceholder} size={13} lineHeight={19} style={{ lineClamp: 4 }}>{promptPreview(draft.prompt) || 'What the agent does each time'}</Para>
          </div>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 10, minWidth: 0 }}>
        {computers.length > 1 ? (
          <PickerMenu testId="schedule-proposal-computers" side="top" align="start" width={260} padding={6} gap={2} disabled={busy} trigger={computerChip}>
            {computers.map((choice, i) => (
              <PickerItem key={key(i)} id={key(i)} testId={`schedule-proposal-computer-${i}`} onSelect={() => setDraft((d) => withScheduleComputer(d, choice))} style={{ minHeight: 30, paddingLeft: 10, paddingRight: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, minWidth: 0 }}>
                  <Label color={t.text} weight={500} lineHeight={17.5} truncate>{scheduleChoiceLabel(choice, here)}</Label>
                  {choice.offline && <Label color={t.textTertiary} size={12} lineHeight={16}>offline</Label>}
                </div>
                <CheckMark color={t.text} visible={i === chosen} />
              </PickerItem>
            ))}
          </PickerMenu>
        ) : computerChip(false)}
        <PickerChip size="sm" mark={draft.provider.kind} chevron={false} label={`Agent: ${scheduleProposalModel(input, modelName)}`} testId="schedule-proposal-model">{scheduleProposalModel(input, modelName)}</PickerChip>
        <PickerChip
          size="sm" bare open={more} onClick={() => setMore((open) => !open)} testId="schedule-proposal-more"
          style={{ borderWidth: 1, borderColor: c.ink(0.14) }}
        >{more ? 'Less' : 'More'}</PickerChip>
      </div>
      <Collapse open={more}>
        <div style={{ paddingTop: 2 }}>
          <KeyValueWell testId="schedule-proposal-words" keyWidth={104} rows={rows} />
        </div>
      </Collapse>
      {(error || (draft.prompt !== input.draft.prompt && problem)) && (
        <Label color={t.red} size={12} lineHeight={17} style={{ marginTop: 8 }}>{error || problem || ''}</Label>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 12, minHeight: 28 }}>
        <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="schedule-proposal-decline" disabled={busy} onClick={() => void respond({ decision: 'deny' })}>Decline</Button>
        <Button variant="secondary" size="sm" testId="schedule-proposal-editor" disabled={busy} onClick={openEditor}>Edit…</Button>
        <div style={{ flexGrow: 1 }} />
        <Button variant="primary" size="sm" swap onKeyboard={keyboardAnswer} kbd="⌘↵" testId="schedule-proposal-approve" disabled={busy || !!problem} onClick={approve}>{busy ? 'Saving…' : 'Approve'}</Button>
      </div>
    </CardShell>
  )
}
