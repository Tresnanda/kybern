// A server's sheet in Settings → Tools, opened by a click on a saved server's row or a found server's Add (a new one is pasted:
// `AddServer.tsx`). A saved server leads with its tile, status and Sign in or Sign out. Then only what the person must give: the
// values an agent's config had written in, asked for by name. The technical rest is folded under Details: name, command or URL,
// folder, variables, OAuth client, process and who else gets it. Remove (asked first) sits on the footer's leading edge. Secret
// values show hidden; a saved one shows as "Saved" and is kept unless a new value is typed.
import { useState } from 'react'
import type { McpServerEntry, McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { DialogHeader, Disclosure, DialogBody, DialogFooter, Field, Hint } from '../kit/Dialog.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Switch } from '../kit/Switch.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Dialog } from '../nav/overlay.tsx'
import { describe } from '../problems/describe.ts'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { useSettingsModal } from '../settings/controls.tsx'
import { pickFolder } from '../settings/external.ts'
import { CommandField } from '../settings/CommandField.tsx'
import { Label, useTheme } from '../ui.tsx'
import { draftErrors, firstToEnter, hasErrors, offersSignIn, serverFromDraft, statusLabel, statusTone, variableDraft, type DraftErrors, type ServerDraft, type VariableDraft } from './model.ts'
import { shownName } from './catalog.ts'
import { valueLabel } from './paste.ts'
import { AccountsField, showsAccounts } from './Accounts.tsx'
import { InSandboxes } from './InSandboxes.tsx'
import { ServerTile } from './ServerTile.tsx'
import { SignInPanel } from './SignInPanel.tsx'
import { toolsClient, useToolsMachine } from './machine.ts'
import { signInTo, usePendingSignIn } from './signIn.ts'
import { RowDetail } from '../settings/type.tsx'

export interface ServerDialogProps {
  initial: ServerDraft
  /** The saved server this sheet shows, as the list last read it; null for a new one. */
  entry?: McpServerEntry | null
  /** The other servers' names. */
  taken: readonly string[]
  /** Settings of the agent's entry Kybern doesn't carry over (a found server). */
  dropped?: readonly string[]
  onClose: () => void
  onSaved: (list: McpServersListResult) => void
  onSignOut?: (name: string) => Promise<void>
  onRemove?: (name: string) => Promise<void>
  /** Check the saved server again (its problem's Try again). */
  onCheck?: (name: string) => Promise<void>
  /** An account was added, renamed, made the default or removed: the list the daemon answered with. */
  onAccountsChanged?: (list: McpServersListResult) => void
}

export function ServerDialog({ initial, entry, taken, dropped = [], onClose, onSaved, onSignOut, onRemove, onCheck, onAccountsChanged }: ServerDialogProps) {
  const machine = useToolsMachine()
  useSettingsModal(true)
  const [draft, setDraft] = useState(initial)
  const [tried, setTried] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const [confirming, setConfirming] = useState(false)
  const errors = draftErrors(draft, taken)
  const change = (patch: Partial<ServerDraft>) => { setDraft((current) => ({ ...current, ...patch })); setError(null) }
  const editing = !!initial.previousName
  const title = entry ? shownName(entry) : initial.previousName ?? ''
  const name = draft.name.trim()
  const [details, setDetails] = useState(false)
  const save = async () => {
    setTried(true)
    if (busy) return
    if (hasErrors(errors)) { if (hasErrors(detailErrors(draft, errors))) setDetails(true); return }
    setBusy(true); setError(null)
    try {
      const renamed = editing && initial.previousName !== name
      onSaved(await toolsClient(machine).call('mcp.servers.save', { name, server: serverFromDraft(draft), ...(renamed ? { previous_name: initial.previousName } : {}) }))
    } catch (e) {
      setError(failure(`save ${name}`, e))
    } finally { setBusy(false) }
  }
  return <Dialog onClose={onClose} width={560} testId="mcp-server-dialog">
    <DialogHeader title={editing ? title : `Add ${initial.name}`} onClose={onClose} />
    <DialogBody footer scroll>
      {entry && <StatusWell entry={entry} onSignOut={(entry.server.accounts?.length ?? 0) > 0 ? undefined : onSignOut} onCheck={onCheck} />}
      {entry && onAccountsChanged && showsAccounts(entry) && <AccountsField entry={entry} onChanged={onAccountsChanged} />}
      <NeededValues draft={draft} errors={errors} tried={tried} autoFocus onChange={change} onSubmit={() => void save()} />
      <Disclosure testId="mcp-server-details" label="Details" open={details} toggle={() => setDetails(!details)} />
      {details && <ServerDetails draft={draft} errors={errors} tried={tried} onChange={change} onSubmit={() => void save()} />}
      {dropped.length > 0 && <Hint>{`Kybern doesn’t carry over ${dropped.join(', ')}.`}</Hint>}
      {error && <ProblemLine error={error.error} action={error.action} testId="mcp-server-save-problem" />}
    </DialogBody>
    <DialogFooter>
      {editing && onRemove && <div style={{ display: 'flex', flexGrow: 1 }}><Button size="lg" danger testId="mcp-server-remove" onClick={() => setConfirming(true)}>Remove server</Button></div>}
      <Button size="lg" testId="mcp-server-cancel" onClick={onClose}>Cancel</Button>
      <Button size="lg" variant="primary" testId="mcp-server-save" busy={busy} disabled={busy} onClick={() => void save()}>{editing ? 'Save' : 'Add server'}</Button>
    </DialogFooter>
    {editing && onRemove && <AlertDialog open={confirming} onOpenChange={setConfirming} width={420} testId="mcp-server-remove-confirm-dialog">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Remove ${title}?`}</AlertDialogTitle>
        <AlertDialogDescription>{entry?.signed_in ? 'Agents lose it in their next session, and Kybern forgets its sign-in and saved values.' : 'Agents lose it in their next session, and Kybern forgets its saved values.'}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="secondary" testId="mcp-server-remove-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="mcp-server-remove-confirm" onClick={() => void onRemove(initial.previousName!)}>{`Remove ${title}`}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>}
  </Dialog>
}

/** What stops Save under Details, without the values asked for above them. */
export function detailErrors(draft: ServerDraft, errors: DraftErrors): DraftErrors {
  const asked = new Set(neededRows(draft).map((row) => row.id))
  return { ...errors, rows: Object.fromEntries(Object.entries(errors.rows).filter(([id]) => !asked.has(id))) }
}
const rowsOf = (draft: ServerDraft) => (draft.kind === 'stdio' ? draft.env : draft.headers)
const withRows = (draft: ServerDraft, rows: VariableDraft[]): Partial<ServerDraft> => (draft.kind === 'stdio' ? { env: rows } : { headers: rows })
/** The values only the person has: an agent's config had them written in, or a guide left a stand-in. */
export const neededRows = (draft: ServerDraft) => rowsOf(draft).filter((row) => row.required)

/** One field for each value only the person has, named in words. */
export function NeededValues({ draft, errors, tried, autoFocus = false, onChange, onSubmit }: { draft: ServerDraft; errors: DraftErrors; tried: boolean; autoFocus?: boolean; onChange: (patch: Partial<ServerDraft>) => void; onSubmit: () => void }) {
  const [first] = useState(() => firstToEnter(draft))
  return <>{neededRows(draft).map((row) => {
    const label = row.name === 'Authorization' ? 'Token' : valueLabel(row.name)
    return <Field key={row.id} label={label}>
      <TextField testId={`mcp-variable-value-${row.id}`} label={label} size="lg" secure={row.secret} autoFocus={autoFocus && row.id === first} placeholder={row.saved ? 'Saved' : 'Paste it here'} value={row.value} invalid={tried && !!errors.rows[row.id]} {...{ spellcheck: false, autocomplete: 'off' }}
        onChange={(value) => onChange(withRows(draft, rowsOf(draft).map((item) => (item.id === row.id ? { ...item, value } : item))))} onSubmit={onSubmit} width="100%" />
      {tried && errors.rows[row.id] && <FieldError>{`Enter the ${label.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase())}`}</FieldError>}
    </Field>
  })}</>
}

/** The whole server, for those who want to change how it is reached and run. */
export function ServerDetails({ draft, errors, tried, onChange, onSubmit }: { draft: ServerDraft; errors: DraftErrors; tried: boolean; onChange: (patch: Partial<ServerDraft>) => void; onSubmit: () => void }) {
  const t = useTheme()
  const machine = useToolsMachine()
  // A name is checked as it is typed; the other fields once Save was pressed.
  const nameError = tried || draft.name ? errors.name : undefined
  const shown = (message: string | undefined) => (tried ? message : undefined)
  const rows = rowsOf(draft)
  const base = (patch: Partial<NonNullable<ServerDraft['base']>>) => onChange({ base: { ...draft.base, ...patch } })
  return <>
    <Field label="Name">
      <TextField testId="mcp-server-name" label="Name" placeholder="github" value={draft.name} invalid={!!nameError} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(value) => onChange({ name: value.toLowerCase() })} onSubmit={onSubmit} width="100%" />
      {nameError && <FieldError>{nameError}</FieldError>}
    </Field>
    <Segmented testId="mcp-server-kind" aria-label="How Kybern reaches it" value={draft.kind} onChange={(kind) => onChange({ kind: kind as ServerDraft['kind'] })} options={[{ value: 'stdio', label: 'Command' }, { value: 'http', label: 'Link' }]} />
    {draft.kind === 'stdio' ? <>
      <Field label="Command">
        <CommandField testId="mcp-server-command" label="Command" placeholder="npx -y @playwright/mcp@latest" program={draft.command} args={draft.args.split('\n').filter(Boolean)} invalid={!!shown(errors.command)} onChange={(command, args) => onChange({ command, args: args.join('\n') })} onSubmit={onSubmit} />
        {shown(errors.command) && <FieldError>{shown(errors.command)!}</FieldError>}
      </Field>
      <Field label="Working folder">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <TextField testId="mcp-server-cwd" label="Working folder" placeholder="The project’s folder" value={draft.cwd} {...{ spellcheck: false }} onChange={(cwd) => onChange({ cwd })} width="100%" />
          {!machine && <Button testId="mcp-server-cwd-choose" onClick={() => void pickFolder().then((cwd) => { if (cwd) onChange({ cwd }) })}>Choose…</Button>}
        </div>
      </Field>
    </> : <Field label="Link">
      <TextField testId="mcp-server-url" label="Link" placeholder="https://example.com/mcp" value={draft.url} invalid={!!shown(errors.url)} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(url) => onChange({ url })} onSubmit={onSubmit} width="100%" />
      {shown(errors.url) && <FieldError>{shown(errors.url)!}</FieldError>}
    </Field>}
    <Field label={draft.kind === 'stdio' ? 'Variables' : 'Headers'}>
      {rows.filter((row) => !row.required).map((row) => <VariableRow key={row.id} row={row} kind={draft.kind} error={tried ? errors.rows[row.id] : undefined} onChange={(next) => onChange(withRows(draft, rows.map((item) => (item.id === row.id ? next : item))))} onRemove={() => onChange(withRows(draft, rows.filter((item) => item.id !== row.id)))} />)}
      <div style={{ display: 'flex' }}><Button testId="mcp-server-add-variable" variant="ghost" size="sm" icon={N.plus} onClick={() => onChange(withRows(draft, [...rows, variableDraft({ secret: true })]))}>{draft.kind === 'stdio' ? 'Add variable' : 'Add header'}</Button></div>
    </Field>
    {draft.kind === 'http' && <>
      {/* Open: a client registered with the server by hand. Closed: discovery and dynamic registration. */}
      <Disclosure testId="mcp-server-oauth" label="OAuth client" open={draft.oauth} toggle={() => onChange({ oauth: !draft.oauth })} />
      {draft.oauth && <>
        <Field label="Client ID">
          <TextField testId="mcp-server-client-id" label="Client ID" mono value={draft.clientId} invalid={!!shown(errors.clientId)} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(clientId) => onChange({ clientId })} width="100%" />
          {shown(errors.clientId) && <FieldError>{shown(errors.clientId)!}</FieldError>}
        </Field>
        <Field label="Client secret">
          <TextField testId="mcp-server-client-secret" label="Client secret" secure mono placeholder={draft.clientSecretSaved ? 'Saved' : 'Optional'} value={draft.clientSecret} {...{ autocomplete: 'off' }} onChange={(clientSecret) => onChange({ clientSecret })} width="100%" />
        </Field>
        <Field label="Issuer">
          <TextField testId="mcp-server-issuer" label="Issuer" mono placeholder="https://accounts.example.com" value={draft.issuer} {...{ spellcheck: false }} onChange={(issuer) => onChange({ issuer })} width="100%" />
        </Field>
        <Field label="Token endpoint">
          <TextField testId="mcp-server-token-endpoint" label="Token endpoint" mono placeholder="https://accounts.example.com/token" value={draft.tokenEndpoint} {...{ spellcheck: false }} onChange={(tokenEndpoint) => onChange({ tokenEndpoint })} width="100%" />
        </Field>
      </>}
    </>}
    {draft.kind === 'stdio' && <Field label="Process">
      <Segmented testId="mcp-server-process" aria-label="Process" value={draft.base?.process === 'per_session' ? 'per_session' : 'shared'} onChange={(process) => base({ process: process as 'shared' | 'per_session' })} options={[{ value: 'shared', label: 'Shared' }, { value: 'per_session', label: 'One per session' }]} />
    </Field>}
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 28 }}>
      <Label color={t.text} size={13} lineHeight={19.5}>Available to your other machines</Label>
      <Switch testId="mcp-server-share" aria-label="Available to your other machines" checked={draft.base?.share_with_machines !== false} onCheckedChange={(share_with_machines) => base({ share_with_machines })} />
    </div>
    <InSandboxes server={{ ...draft.base, transport: serverFromDraft(draft).transport }} onChange={(in_sandboxes) => base({ in_sandboxes })} />
  </>
}

/** One env variable or header: its name, its value (hidden when secret) and the Secret box. */
function VariableRow({ row, kind, error, onChange, onRemove }: { row: VariableDraft; kind: ServerDraft['kind']; error?: string; onChange: (row: VariableDraft) => void; onRemove: () => void }) {
  const t = useTheme()
  const noun = kind === 'stdio' ? 'variable' : 'header'
  // Turning Secret off can't show a kept value: it is typed again.
  const setSecret = (secret: boolean) => onChange(secret ? { ...row, secret } : { ...row, secret, saved: false })
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <TextField testId={`mcp-variable-name-${row.id}`} label={`${kind === 'stdio' ? 'Variable' : 'Header'} name`} mono placeholder={kind === 'stdio' ? 'API_KEY' : 'Authorization'} value={row.name} invalid={!!error && !row.name.trim()} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(name) => onChange({ ...row, name })} width={170} />
      <TextField testId={`mcp-variable-value-${row.id}`} label={`${row.name || 'Value'}`} mono secure={row.secret} placeholder={row.saved ? 'Saved' : kind === 'stdio' ? '${API_KEY}' : 'Bearer ${TOKEN}'} value={row.value} invalid={!!error && !!row.name.trim()} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(value) => onChange({ ...row, value })} width="100%" />
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <Checkbox testId={`mcp-variable-secret-${row.id}`} aria-label="Secret" checked={row.secret} onCheckedChange={setSecret} />
        <RowDetail>Secret</RowDetail>
      </div>
      <IconButton testId={`mcp-variable-remove-${row.id}`} icon={N.x} label={`Remove ${row.name || noun}`} onClick={onRemove} />
    </div>
    {error && <FieldError>{error}</FieldError>}
  </div>
}

export function FieldError({ children }: { children: string }) {
  const t = useTheme()
  return <div role="alert"><Label color={t.red} size={12} lineHeight={17}>{children}</Label></div>
}

/** A saved server's tile and status, with Sign in or Sign out; under it, what went wrong, or the sign-in that waits for the browser. */
function StatusWell({ entry, onSignOut, onCheck }: { entry: McpServerEntry; onSignOut?: (name: string) => Promise<void>; onCheck?: (name: string) => Promise<void> }) {
  const t = useTheme()
  const c = useControls()
  const machine = useToolsMachine()
  const sign = usePendingSignIn(entry.name, machine)
  const [busy, setBusy] = useState(false)
  const tone = statusTone(entry.status)
  const status = sign ? (sign.phase === 'starting' ? 'Opening the sign-in page…' : 'Waiting for your browser…') : entry.signed_in && entry.status === 'connected' ? 'Connected and signed in' : statusLabel(entry)
  const color = sign ? t.text : tone === 'danger' ? t.red : tone === 'warning' ? t.warning : t.text
  const signOut = async () => { setBusy(true); try { await onSignOut?.(entry.name) } finally { setBusy(false) } }
  const problem = entry.problem && entry.problem.kind !== 'mcp_sign_in_required' ? entry.problem : null
  return <div testId="mcp-server-status" style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 10, paddingBottom: 10, paddingLeft: 10, paddingRight: 12, borderRadius: 14, backgroundColor: c.chip.bg }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <ServerTile name={entry.name} transport={entry.server.transport} listed signedIn={!!entry.signed_in} />
      <Label color={color} size={14} lineHeight={20} weight={500} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{status}</Label>
      {offersSignIn(entry) && !sign && <Button testId="mcp-server-status-sign-in" size="sm" onClick={() => void signInTo(entry.name, machine)}>Sign in</Button>}
      {entry.signed_in && onSignOut && <Button testId="mcp-server-sign-out" size="sm" busy={busy} disabled={busy} onClick={() => void signOut()}>Sign out</Button>}
    </div>
    {/* Lined up with the status text (the tile's 40 and the 12 after it); a ghost button's label, inside its 8 of padding. */}
    {(problem && !sign) || sign ? <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: sign ? 44 : 52, minWidth: 0 }}>
      {problem && !sign && <ProblemRow flush {...problemProps(describe({ data: { problem } }, { action: `start ${entry.name}` }), { retry: () => void onCheck?.(entry.name) }, `mcp-server-problem-${entry.name}`)} />}
      {sign && <SignInPanel sign={sign} machineId={machine} testId={`mcp-server-sign-in-panel-${entry.name}`} />}
    </div> : null}
  </div>
}
