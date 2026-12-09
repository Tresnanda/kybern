// `kybern_schedule`'s card: an agent proposes a schedule and nothing exists until the reader answers. The name, the prompt and
// the computer are edited in place; everything else reads as the daemon worded it, and "Open in editor" takes the proposal to
// the schedule editor, whose save approves this card with the edited draft (`schedules/ScheduleEditor.tsx`).
import { useEffect, useState } from 'react'
import type { ApprovalDecision, ApprovalRequest, ScheduleProposalInput } from '../../../../packages/kybern-client/src/types.ts'
import { sameScheduleMachine, scheduleProposalAgent, scheduleProposalAnswer, scheduleProposalProblem, scheduleProposalTiming, withScheduleComputer } from '../../../../packages/kybern-client/src/scheduleTools.ts'
import { findModel } from '../../../../packages/kybern-client/src/models.ts'
import { useComposer } from '../composer/store.ts'
import { problemSentence } from '../problems/sentence.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Select } from '../kit/Select.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { isPrimary } from '../platform/keys.ts'
import { editProposal } from '../schedules/store.ts'
import { respondApproval } from '../transcript/store.ts'
import { CardShell, Hints, KeyValueWell, RequestBody, RequestHeader } from './Card.tsx'
import { keyboardAnswer } from './Panel.tsx'

const key = (index: number) => String(index)

export function ScheduleProposalPanel({ approval, input, count }: { approval: ApprovalRequest; input: ScheduleProposalInput; count: number }) {
  const [draft, setDraft] = useState(input.draft)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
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
  const rows = [
    { key: 'When', value: scheduleProposalTiming(input, draft) },
    { key: 'Project', value: input.words.project },
    { key: 'Agent', value: scheduleProposalAgent(input, modelName) },
    { key: 'Permissions', value: input.words.permissions },
    { key: 'Each run', value: input.words.each_run },
    { key: 'If it can’t run', value: input.words.if_missed },
  ].filter((row) => row.value)
  return (
    <CardShell testId="schedule-proposal" stealFocus={false}>
      <RequestHeader glyph={N.clock} title="Approve this schedule?" badge={count > 1 ? `1 of ${count}` : undefined} meta="Nothing runs until you approve it." />
      <RequestBody>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
          <TextField label="Schedule name" testId="schedule-proposal-name" value={draft.name} placeholder={input.words.name} disabled={busy} onChange={(name) => { setError(''); setDraft((d) => ({ ...d, name })) }} />
          <TextArea label="What the agent does each time" testId="schedule-proposal-prompt" value={draft.prompt} disabled={busy} minRows={2} maxRows={6} onChange={(prompt) => { setError(''); setDraft((d) => ({ ...d, prompt })) }} />
          {computers.length > 1 && (
            <Select
              label="Computer"
              testId="schedule-proposal-computer"
              surface="composer"
              size="sm"
              disabled={busy}
              value={chosen >= 0 ? key(chosen) : null}
              placeholder={input.words.computer}
              options={computers.map((choice, i) => ({ value: key(i), label: choice.offline ? `${choice.label} · offline` : choice.label }))}
              onValueChange={(value) => { const choice = computers[Number(value)]; if (choice) setDraft((d) => withScheduleComputer(d, choice)) }}
            />
          )}
        </div>
        <KeyValueWell testId="schedule-proposal-words" keyWidth={104} rows={computers.length > 1 ? rows : [{ key: 'Computer', value: input.words.computer }, ...rows]} />
      </RequestBody>
      <Hints
        error={error || (draft.prompt !== input.draft.prompt ? problem ?? '' : '')}
        left={<Button variant="ghost" size="sm" testId="schedule-proposal-editor" disabled={busy} onClick={openEditor}>Open in editor</Button>}
        right={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="schedule-proposal-decline" disabled={busy} onClick={() => void respond({ decision: 'deny' })}>Decline</Button>
            <Button variant="primary" size="sm" swap onKeyboard={keyboardAnswer} kbd="⌘↵" testId="schedule-proposal-approve" disabled={busy || !!problem} onClick={approve}>{busy ? 'Saving…' : 'Approve'}</Button>
          </div>
        }
      />
    </CardShell>
  )
}
