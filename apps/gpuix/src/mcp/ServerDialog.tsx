// Add server and Edit in Settings → Tools: a name, then a command (arguments, working folder, environment) or a URL (headers, an
// optional OAuth client). Secret values show hidden; a saved one shows as "Saved" and is kept unless a new value is typed. A server
// found in an agent's config opens here prefilled, with the values that config had written in asked for again (the first one focused).
import { useState } from 'react'
import type { McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { Disclosure, DialogBody, DialogFooter, Field, Hint } from '../environments/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { useSettingsModal } from '../settings/controls.tsx'
import { requireClient } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { draftErrors, firstToEnter, hasErrors, serverFromDraft, variableDraft, type ServerDraft, type VariableDraft } from './model.ts'

export interface ServerDialogProps {
  initial: ServerDraft
  /** The other servers' names. */
  taken: readonly string[]
  /** Settings of the agent's entry Kybern doesn't carry over (a found server). */
  dropped?: readonly string[]
  onClose: () => void
  onSaved: (list: McpServersListResult) => void
}

export function ServerDialog({ initial, taken, dropped = [], onClose, onSaved }: ServerDialogProps) {
  const t = useTheme()
  useSettingsModal(true)
  const [draft, setDraft] = useState(initial)
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const [focusRow] = useState(() => firstToEnter(initial))
  const errors = draftErrors(draft, taken)
  const change = (patch: Partial<ServerDraft>) => { setDraft((current) => ({ ...current, ...patch })); setError(null) }
  const editing = !!initial.previousName
  const name = draft.name.trim()
  const save = async () => {
    setTried(true)
    if (busy || hasErrors(errors)) return
    setBusy(true); setError(null)
    try {
      const renamed = editing && initial.previousName !== name
      onSaved(await requireClient().call('mcp.servers.save', { name, server: serverFromDraft(draft), ...(renamed ? { previous_name: initial.previousName } : {}) }))
    } catch (e) {
      setError(failure(`save ${name}`, e))
    } finally { setBusy(false) }
  }
  // A name is checked as it is typed; the other fields once Save was pressed.
  const nameError = tried || draft.name ? errors.name : undefined
  const shown = (message: string | undefined) => (tried ? message : undefined)
  const variables = draft.kind === 'stdio' ? draft.env : draft.headers
  const setVariables = (next: VariableDraft[]) => change(draft.kind === 'stdio' ? { env: next } : { headers: next })
  return <Dialog onClose={onClose} width={560} testId="mcp-server-dialog">
    <DialogHeader title={editing ? `Edit ${initial.previousName}` : 'Add server'} onClose={onClose} />
    <DialogBody footer scroll>
      <Field label="Name">
        <TextField testId="mcp-server-name" label="Name" mono placeholder="github" value={draft.name} invalid={!!nameError} autoFocus={!focusRow} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(value) => change({ name: value.toLowerCase() })} onSubmit={() => void save()} width="100%" />
        {nameError && <FieldError>{nameError}</FieldError>}
      </Field>
      <Segmented testId="mcp-server-kind" aria-label="How Kybern reaches it" value={draft.kind} onChange={(kind) => change({ kind: kind as ServerDraft['kind'] })} options={[{ value: 'stdio', label: 'Command' }, { value: 'http', label: 'URL' }]} />
      {draft.kind === 'stdio' ? <>
        <Field label="Command">
          <TextField testId="mcp-server-command" label="Command" mono placeholder="npx" value={draft.command} invalid={!!shown(errors.command)} {...{ spellcheck: false }} onChange={(command) => change({ command })} width="100%" />
          {shown(errors.command) && <FieldError>{shown(errors.command)!}</FieldError>}
        </Field>
        <Field label="Arguments, one per line">
          <TextArea testId="mcp-server-args" label="Arguments, one per line" placeholder={'-y\n@playwright/mcp@latest'} value={draft.args} onChange={(args) => change({ args })} width="100%" minRows={2} maxRows={6} style={{ fontFamily: FONT_MONO }} />
        </Field>
        <Field label="Working folder">
          <TextField testId="mcp-server-cwd" label="Working folder" mono placeholder="The project’s folder" value={draft.cwd} {...{ spellcheck: false }} onChange={(cwd) => change({ cwd })} width="100%" />
        </Field>
      </> : <>
        <Field label="URL">
          <TextField testId="mcp-server-url" label="URL" mono placeholder="https://example.com/mcp" value={draft.url} invalid={!!shown(errors.url)} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(url) => change({ url })} width="100%" />
          {shown(errors.url) && <FieldError>{shown(errors.url)!}</FieldError>}
        </Field>
      </>}
      <Field label={draft.kind === 'stdio' ? 'Environment variables' : 'Headers'}>
        {variables.map((row) => <VariableRow key={row.id} row={row} kind={draft.kind} autoFocus={row.id === focusRow} error={tried || row.required ? errors.rows[row.id] : undefined} onChange={(next) => setVariables(variables.map((item) => (item.id === row.id ? next : item)))} onRemove={() => setVariables(variables.filter((item) => item.id !== row.id))} />)}
        <div style={{ display: 'flex' }}><Button testId="mcp-server-add-variable" variant="ghost" size="sm" icon={N.plus} onClick={() => setVariables([...variables, variableDraft({ secret: draft.kind === 'http' })])}>{draft.kind === 'stdio' ? 'Add variable' : 'Add header'}</Button></div>
      </Field>
      {draft.kind === 'http' && <>
        {/* Open: a client registered with the server by hand. Closed: discovery and dynamic registration. */}
        <Disclosure testId="mcp-server-oauth" label="OAuth client" open={draft.oauth} toggle={() => change({ oauth: !draft.oauth })} />
        {draft.oauth && <>
          <Field label="Client ID">
            <TextField testId="mcp-server-client-id" label="Client ID" mono value={draft.clientId} invalid={!!shown(errors.clientId)} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(clientId) => change({ clientId })} width="100%" />
            {shown(errors.clientId) && <FieldError>{shown(errors.clientId)!}</FieldError>}
          </Field>
          <Field label="Client secret">
            <TextField testId="mcp-server-client-secret" label="Client secret" secure mono placeholder={draft.clientSecretSaved ? 'Saved' : 'Optional'} value={draft.clientSecret} {...{ autocomplete: 'off' }} onChange={(clientSecret) => change({ clientSecret })} width="100%" />
          </Field>
          <Field label="Issuer">
            <TextField testId="mcp-server-issuer" label="Issuer" mono placeholder="https://accounts.example.com" value={draft.issuer} {...{ spellcheck: false }} onChange={(issuer) => change({ issuer })} width="100%" />
          </Field>
          <Field label="Token endpoint">
            <TextField testId="mcp-server-token-endpoint" label="Token endpoint" mono placeholder="https://accounts.example.com/token" value={draft.tokenEndpoint} {...{ spellcheck: false }} onChange={(tokenEndpoint) => change({ tokenEndpoint })} width="100%" />
          </Field>
        </>}
      </>}
      {dropped.length > 0 && <Hint>{`Kybern doesn’t carry over ${dropped.join(', ')}.`}</Hint>}
      {error && <ProblemLine error={error.error} action={error.action} testId="mcp-server-save-problem" />}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" testId="mcp-server-cancel" onClick={onClose}>Cancel</Button>
      <Button size="lg" variant="primary" testId="mcp-server-save" busy={busy} disabled={busy} onClick={() => void save()}>{editing ? 'Save' : 'Add server'}</Button>
    </DialogFooter>
  </Dialog>
}

/** One env variable or header: its name, its value (hidden when secret) and the Secret box. */
function VariableRow({ row, kind, autoFocus, error, onChange, onRemove }: { row: VariableDraft; kind: ServerDraft['kind']; autoFocus: boolean; error?: string; onChange: (row: VariableDraft) => void; onRemove: () => void }) {
  const t = useTheme()
  const noun = kind === 'stdio' ? 'variable' : 'header'
  // Turning Secret off can't show a kept value: it is typed again.
  const setSecret = (secret: boolean) => onChange(secret ? { ...row, secret } : { ...row, secret, saved: false })
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <TextField testId={`mcp-variable-name-${row.id}`} label={`${kind === 'stdio' ? 'Variable' : 'Header'} name`} mono placeholder={kind === 'stdio' ? 'API_KEY' : 'Authorization'} value={row.name} invalid={!!error && !row.name.trim()} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(name) => onChange({ ...row, name })} width={170} />
      <TextField testId={`mcp-variable-value-${row.id}`} label={`${row.name || 'Value'}`} mono secure={row.secret} autoFocus={autoFocus} placeholder={row.saved ? 'Saved' : kind === 'stdio' ? '${API_KEY}' : 'Bearer ${TOKEN}'} value={row.value} invalid={!!error && !!row.name.trim()} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(value) => onChange({ ...row, value })} width="100%" />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <Checkbox testId={`mcp-variable-secret-${row.id}`} aria-label="Secret" checked={row.secret} onCheckedChange={setSecret} />
        <Label color={t.textSecondary} size={13} lineHeight={19}>Secret</Label>
      </div>
      <IconButton testId={`mcp-variable-remove-${row.id}`} icon={N.x} label={`Remove ${row.name || noun}`} onClick={onRemove} />
    </div>
    {error && <FieldError>{error}</FieldError>}
  </div>
}

function FieldError({ children }: { children: string }) {
  const t = useTheme()
  return <div role="alert"><Label color={t.red} size={12} lineHeight={17}>{children}</Label></div>
}
