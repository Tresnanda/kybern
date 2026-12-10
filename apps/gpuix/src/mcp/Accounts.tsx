// A server's accounts in its sheet (design `mcp-gateway` §10, D10): each OAuth sign-in or set of secret header values, the default one
// marked, and a menu to make one the default, rename it, sign it in again or remove it (asked first). Add account runs the same sign-in
// again, or, for a server that sends secret headers, asks for another set of them. Agents always see one name; projects and threads pick
// the account in their tool settings.
import { useState } from 'react'
import { MCP_FIRST_ACCOUNT, type McpAccount, type McpServerEntry, type McpServersListResult } from '../../../../packages/kybern-client/src/types.ts'
import { DialogBody, DialogFooter, Field } from '../environments/kit.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Avatar } from '../kit/Avatar.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Dialog, DialogHeader, Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { requireClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { signInTo, usePendingSignIn } from './signIn.ts'

/** A server whose accounts are sets of header values: it sends secret headers. */
export const takesValues = (entry: Pick<McpServerEntry, 'server'>) => entry.server.transport.type === 'http' && (entry.server.transport.headers ?? []).some((header) => header.secret)

/** Whether the sheet shows accounts: an HTTP server with accounts, or one that sends secret headers (it can get a second set). */
export const showsAccounts = (entry: McpServerEntry) => entry.server.transport.type === 'http' && ((entry.server.accounts?.length ?? 0) > 0 || takesValues(entry))

function defaultOf(entry: McpServerEntry): string | undefined {
  const accounts = entry.server.accounts ?? []
  return accounts.some((account) => account.id === entry.server.default_account) ? entry.server.default_account! : accounts[0]?.id
}

export function AccountsField({ entry, onChanged }: { entry: McpServerEntry; onChanged: (list: McpServersListResult) => void }) {
  const c = useControls()
  const sign = usePendingSignIn(entry.name)
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState<McpAccount | null>(null)
  const [removing, setRemoving] = useState<McpAccount | null>(null)
  const accounts = entry.server.accounts ?? []
  const values = takesValues(entry)
  const fallback = defaultOf(entry)
  const call = async (action: string, run: () => Promise<McpServersListResult>) => {
    try { onChanged(await run()) } catch (error) { toastProblem(error, { action }) }
  }
  const add = () => values ? setAdding(true) : void signInTo(entry.name, undefined, { addAccount: true, known: accounts.length })
  return <Field label="Accounts">
    {accounts.length > 0 && <div testId="mcp-accounts" style={{ display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4, borderRadius: 14, backgroundColor: c.chip.bg }}>
      {accounts.map((account, index) => <AccountRow key={account.id} entry={entry} account={account} first={index === 0} isDefault={account.id === fallback} signedOut={!!entry.signed_out_accounts?.includes(account.id)}
        onDefault={() => void call(`make ${account.label} the default`, () => requireClient().call('mcp.accounts.update', { name: entry.name, account: account.id, make_default: true }))}
        onRename={() => setRenaming(account)}
        onRemove={() => setRemoving(account)} />)}
    </div>}
    <div style={{ display: 'flex' }}><Button testId="mcp-account-add" variant="ghost" size="sm" icon={N.plus} disabled={!!sign} onClick={add}>Add account</Button></div>
    {adding && <AddValuesDialog entry={entry} onClose={() => setAdding(false)} onAdded={(list) => { setAdding(false); onChanged(list) }} />}
    {renaming && <RenameDialog entry={entry} account={renaming} onClose={() => setRenaming(null)} onSaved={(list) => { setRenaming(null); onChanged(list) }} />}
    <AlertDialog open={!!removing} onOpenChange={(open) => { if (!open) setRemoving(null) }} width={420} testId="mcp-account-remove-dialog">
      {removing && <>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Remove ${removing.label}?`}</AlertDialogTitle>
          <AlertDialogDescription>{removing.values ? 'Kybern forgets these values. Projects and threads that use this account switch to the default.' : 'Kybern forgets this sign-in. Projects and threads that use this account switch to the default.'}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose variant="outline" testId="mcp-account-remove-cancel">Cancel</AlertDialogClose>
          <AlertDialogClose variant="destructive" testId="mcp-account-remove-confirm" onClick={() => void call(`remove ${removing.label}`, () => requireClient().call('mcp.accounts.remove', { name: entry.name, account: removing.id }))}>Remove account</AlertDialogClose>
        </AlertDialogFooter>
      </>}
    </AlertDialog>
  </Field>
}

/** One account: its letter, its name (and who the issuer says it is, when that differs), Default, and its menu. */
function AccountRow({ entry, account, first, isDefault, signedOut, onDefault, onRename, onRemove }: { entry: McpServerEntry; account: McpAccount; first: boolean; isDefault: boolean; signedOut: boolean; onDefault: () => void; onRename: () => void; onRemove: () => void }) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  // The values the server was saved with are changed by editing the server, not removed here.
  const removable = !(account.values && account.id === MCP_FIRST_ACCOUNT)
  const line = signedOut ? 'Sign in again' : account.identity && account.identity !== account.label ? account.identity : null
  return <div testId={`mcp-account-${account.id}`} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, paddingLeft: 12, paddingRight: 6, ...(first ? {} : { borderTopWidth: 1, borderColor: t.border }) }}>
    <Avatar login={account.label} size={24} />
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{account.label}</Label>
      {line && <Label color={signedOut ? t.warning : t.textSecondary} size={12} lineHeight={16} truncate>{line}</Label>}
    </div>
    {isDefault && <Label color={t.textSecondary} size={12} lineHeight={16}>Default</Label>}
    <Menu testId={`mcp-account-menu-${account.id}`} align="end" minWidth={200} priority={7} onOpenChange={setOpen} trigger={() => <IconButton testId={`mcp-account-more-${account.id}`} size="sm" icon={N.ellipsis} label={`More for ${account.label}`} active={open} />}>
      {!isDefault && <MenuItem id="default" testId={`mcp-account-default-${account.id}`} label="Make default" onSelect={onDefault} />}
      <MenuItem id="rename" testId={`mcp-account-rename-${account.id}`} label="Rename…" onSelect={onRename} />
      {!account.values && <MenuItem id="signin" testId={`mcp-account-signin-${account.id}`} label="Sign in again" onSelect={() => void signInTo(entry.name, undefined, { account: account.id })} />}
      {removable && <><MenuSeparator /><MenuItem id="remove" testId={`mcp-account-remove-${account.id}`} label="Remove account…" destructive onSelect={onRemove} /></>}
    </Menu>
  </div>
}

function RenameDialog({ entry, account, onClose, onSaved }: { entry: McpServerEntry; account: McpAccount; onClose: () => void; onSaved: (list: McpServersListResult) => void }) {
  const [label, setLabel] = useState(account.label)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const save = async () => {
    if (busy || !label.trim()) return
    setBusy(true); setError(null)
    try { onSaved(await requireClient().call('mcp.accounts.update', { name: entry.name, account: account.id, label: label.trim() })) }
    catch (e) { setError(failure(`rename ${account.label}`, e)) } finally { setBusy(false) }
  }
  return <Dialog onClose={onClose} width={400} testId="mcp-account-rename-dialog">
    <DialogHeader title="Rename account" onClose={onClose} />
    <DialogBody footer>
      <TextField testId="mcp-account-label" label="Name" autoFocus value={label} {...{ spellcheck: false }} onChange={(value) => { setLabel(value); setError(null) }} onSubmit={() => void save()} width="100%" />
      {error && <ProblemLine error={error.error} action={error.action} testId="mcp-account-rename-problem" />}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" testId="mcp-account-rename-cancel" onClick={onClose}>Cancel</Button>
      <Button size="lg" variant="primary" testId="mcp-account-rename-save" busy={busy} disabled={busy || !label.trim()} onClick={() => void save()}>Rename</Button>
    </DialogFooter>
  </Dialog>
}

/** Another set of the server's secret header values: a name for it, then each value. */
function AddValuesDialog({ entry, onClose, onAdded }: { entry: McpServerEntry; onClose: () => void; onAdded: (list: McpServersListResult) => void }) {
  const names = entry.server.transport.type === 'http' ? (entry.server.transport.headers ?? []).filter((header) => header.secret).map((header) => header.name) : []
  const [label, setLabel] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const ready = !!label.trim() && names.every((name) => !!values[name]?.trim())
  const save = async () => {
    if (busy || !ready) return
    setBusy(true); setError(null)
    try {
      onAdded(await requireClient().call('mcp.accounts.add', { name: entry.name, label: label.trim(), values: names.map((name) => ({ name, value: values[name]!.trim(), secret: true })) }))
    } catch (e) { setError(failure(`add an account to ${entry.name}`, e)) } finally { setBusy(false) }
  }
  return <Dialog onClose={onClose} width={460} testId="mcp-account-add-dialog">
    <DialogHeader title={`Add an account to ${entry.name}`} onClose={onClose} />
    <DialogBody footer>
      <Field label="Name">
        <TextField testId="mcp-account-add-label" label="Name" autoFocus placeholder="Work" value={label} {...{ spellcheck: false }} onChange={(value) => { setLabel(value); setError(null) }} onSubmit={() => void save()} width="100%" />
      </Field>
      {names.map((name) => <Field key={name} label={name}>
        <TextField testId={`mcp-account-add-value-${name}`} label={name} secure mono value={values[name] ?? ''} {...{ spellcheck: false, autocomplete: 'off' }} onChange={(value) => { setValues((current) => ({ ...current, [name]: value })); setError(null) }} onSubmit={() => void save()} width="100%" />
      </Field>)}
      {error && <ProblemLine error={error.error} action={error.action} testId="mcp-account-add-problem" />}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" testId="mcp-account-add-cancel" onClick={onClose}>Cancel</Button>
      <Button size="lg" variant="primary" testId="mcp-account-add-save" busy={busy} disabled={busy || !ready} onClick={() => void save()}>Add account</Button>
    </DialogFooter>
  </Dialog>
}
