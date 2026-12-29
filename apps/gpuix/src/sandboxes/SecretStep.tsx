// The step with a field for a key or a token: the same for a service, an agent and GitHub.
import { useState, type ReactNode } from 'react'
import { problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import { SANDBOX_SUBJECTS } from '../../../../packages/kybern-client/src/types.ts'
import { Field } from '../environments/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { failure, type Failure } from '../problems/Line.tsx'
import { readClipboardText } from '../transcript/store.ts'
import { FieldHint, SheetProblem, SheetStep, type SheetAction } from './sheetParts.tsx'

/** A step with one secret to paste: the field, where to get it, what went wrong with it, and the one action. */
export function SecretStep({ title, description, label, placeholder, hint, page, action, doing, before, other, testId, save }: {
  title: string
  description: string | undefined
  label: string
  placeholder?: string
  /** What fits in the field, or, with `page`, the link to where the person makes it. */
  hint?: string
  page?: string
  action: string
  /** For "Couldn't …". */
  doing: string
  before?: ReactNode
  other?: SheetAction
  testId: string
  save: (value: string) => Promise<unknown>
}) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Failure | null>(null)
  const submit = async () => {
    const key = value.trim()
    if (busy || !key) return
    setBusy(true); setProblem(null)
    try { await save(key) } catch (error) { setProblem(failure(doing, error)); setBusy(false) }
  }
  // Elsewhere the way on is a new key in Settings. Here the person is adding it.
  const refused = !!problem && problemOf(problem.error)?.subject === SANDBOX_SUBJECTS.keyRefused
  return <SheetStep testId={testId} title={title} description={description} other={other}
    primary={{ label: action, testId: `${testId}-save`, busy, disabled: !value.trim(), onClick: () => void submit() }}>
    {before}
    <Field label={label}>
      <TextField
        testId={`${testId}-field`} label={label} secure mono autoFocus width="100%" placeholder={placeholder} value={value} disabled={busy} invalid={!!problem}
        {...{ spellcheck: false, autocomplete: 'off' }}
        onChange={(next) => { setValue(next); setProblem(null) }} onSubmit={() => void submit()}
        trailing={value ? undefined : <PasteButton testId={`${testId}-paste`} onText={(text) => { setValue(text); setProblem(null) }} />}
      />
      {hint && <FieldHint testId={`${testId}-page`} page={page}>{hint}</FieldHint>}
    </Field>
    {problem && <SheetProblem problem={problem} testId={`${testId}-problem`} body={refused ? 'Check that you copied all of it, or make a new one.' : undefined} />}
  </SheetStep>
}

export function PasteButton({ onText, testId }: { onText: (text: string) => void; testId: string }) {
  return <Button variant="ghost" size="sm" testId={testId} onClick={() => void readClipboardText().then((clip) => { const text = clip.trim(); if (text) onText(text) }).catch(() => {})}>Paste</Button>
}
