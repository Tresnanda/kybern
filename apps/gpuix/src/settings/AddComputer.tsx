// "Add computer": the best way first, and the others behind "Other ways". With Kybern Connect that is the account, here and on the
// other computer; a person who joined computers over Tailscale and has no account sees the other ways at once. Only what works now is shown.
import { useEffect, useRef, useState } from 'react'
import { GithubIcon } from '@hugeicons/core-free-icons'
import type { FoundMachine } from '../../../../packages/kybern-client/src/types.ts'
import { openConnectSheet, useConnect } from '../connect/store.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { glyph } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogFooter, DialogHeader, Disclosure, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { TextField } from '../kit/Field.tsx'
import { SheetRows } from '../kit/SheetRows.tsx'
import { openIntro } from '../machines/intro.ts'
import { MachineSetupList } from '../machines/MachineSetup.tsx'
import { addFound, joinByCode, mergeFound, showCode, useNetwork } from '../machines/network.ts'
import { N } from '../nav/glyphs.ts'
import { Dialog } from '../nav/overlay.tsx'
import { writeClipboardText } from '../platform/os.ts'
import { problemLine } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, useSettingsModal } from './controls.tsx'
import { S } from './glyphs.ts'
import { osName } from './machinesModel.ts'
import { closeMachinesSheet } from './machinesSheet.ts'

const GITHUB = glyph(GithubIcon)

export function AddComputer({ found, ownNetwork, code: startWithCode }: { found: FoundMachine[]; /** This person joined computers over Tailscale. */ ownNetwork: boolean; code: boolean }) {
  const [code, setCode] = useState(startWithCode)
  return code ? <WithCode back={() => setCode(false)} /> : <Ways found={found} ownNetwork={ownNetwork} onCode={() => setCode(true)} />
}

function Ways({ found, ownNetwork, onCode }: { found: FoundMachine[]; ownNetwork: boolean; onCode: () => void }) {
  useSettingsModal(true)
  const net = useNetwork()
  const connect = useConnect()
  const account = connect?.allowed ? connect.account : undefined
  const offer = !!connect?.allowed && !account
  // Without an account to sign in to, or for a person who goes without one, there is no better way to hide the others behind.
  const only = !account && (!offer || ownNetwork)
  const [more, setMore] = useState(false)
  const joined = !!net.status?.enabled
  const add = (item: FoundMachine) => void (item.action === 'merge' ? mergeFound(item.found_id).then(() => false) : addFound(item.found_id).then((result) => result.needs_code))
    .then((needsCode) => { if (needsCode) onCode(); else { toast.success(`Added ${item.name}`); closeMachinesSheet() } })
    .catch((error) => toastProblem(error, { action: `add ${item.name}`, machine: item.name }))
  const elsewhere = (open: () => void) => () => { closeMachinesSheet(); open() }
  return <Dialog onClose={closeMachinesSheet} width={480} testId="machines-add-dialog">
    <DialogHeader title="Add computer" {...(offer && !only && !found.length ? { description: 'Sign in with GitHub on both computers.' } : {})} onClose={closeMachinesSheet} />
    <DialogBody scroll footer={offer}>
      <SheetRows label={account || only || more ? 'Found' : undefined}>
        {found.map((item) => <Row key={item.found_id} title={item.name} description={osName(item.os) ?? undefined}>
          <Button testId={`found-${item.found_id}`} size="sm" busy={net.busy === `found:${item.found_id}`} onClick={() => (item.action === 'code' ? onCode() : add(item))}>{item.action === 'code' ? 'Enter code…' : 'Add'}</Button>
        </Row>)}
      </SheetRows>
      {account && <SheetRows>
        <Row key="computer" title="On a Mac, PC or Linux desktop" description={`Open Kybern and continue with GitHub as ${account.login}.`} />
        <Row key="server" title="On a server" description={<Command>kybern connect</Command>}><CopyCommand text="kybern connect" /></Row>
      </SheetRows>}
      {!only && <Disclosure testId="machines-other-ways" label="Other ways" open={more} toggle={() => setMore(!more)} />}
      {(only || more) && <>
        <SheetRows>
          {joined && <Row key="code" title="With a code"><Button testId="machines-with-code" size="sm" label="Add a computer with a code" onClick={onCode}>Use a code…</Button></Row>}
          <Row key="ssh" title="Over SSH or an address"><Button testId="machines-add-ssh" size="sm" label="Add a computer over SSH or an address" onClick={elsewhere(() => showEnvironmentDialog({ kind: 'add' }))}>Set up…</Button></Row>
          {!joined && !net.unavailable && net.status?.tailscale.installed && <Row key="tailscale" title="Over Tailscale"><Button testId="machines-add-tailscale" size="sm" label="Join computers over Tailscale" onClick={elsewhere(() => openIntro())}>Set up…</Button></Row>}
        </SheetRows>
        {joined && <MachineSetupList />}
      </>}
    </DialogBody>
    {offer && <DialogFooter>
      {only ? <><Button size="lg" variant="ghost" testId="machines-add-github" onClick={elsewhere(() => openConnectSheet('computer'))}>Add with GitHub</Button><div style={{ flexGrow: 1 }} /></>
        : <Button size="lg" variant="primary" testId="machines-add-github" icon={GITHUB} onClick={elsewhere(() => openConnectSheet('computer'))}>Continue with GitHub</Button>}
    </DialogFooter>}
  </Dialog>
}

function Command({ children }: { children: string }) {
  return <Label color={useTheme().textSecondary} size={13} lineHeight={18} font={FONT_MONO} style={{ userSelect: 'text' }}>{children}</Label>
}
function CopyCommand({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1400); return () => clearTimeout(timer) }, [copied])
  return <Button testId="machines-copy-command" size="sm" swapIcon icon={copied ? N.check : S.copy} onClick={() => void writeClipboardText(text).then(() => setCopied(true), (error) => { toastProblem(error, { action: 'copy the command' }) })}>Copy</Button>
}

/** The same sheet on both computers: each shows its code, and one of them takes the other's. */
function WithCode({ back }: { back: () => void }) {
  const t = useTheme()
  useSettingsModal(true)
  const [code, setCode] = useState('')
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [own, setOwn] = useState<{ code: string; endpoints: string[] } | null>(null)
  const asked = useRef(false)
  useEffect(() => {
    if (asked.current) return
    asked.current = true
    void showCode().then((result) => setOwn({ code: result.code, endpoints: result.endpoints }), (e) => setError(problemLine(e, { action: 'make a code' })))
  }, [])
  const ready = /^\d{6}$/.test(code.trim()) && !!address.trim()
  /** Both copied together from the other computer: pasting into either field fills both. */
  const fill = (text: string, set: (value: string) => void) => {
    const digits = /(?:^|\D)(\d{6})(?!\d)/.exec(text)?.[1], link = /https?:\/\/\S+/.exec(text)?.[0]
    if (digits && link) { setCode(digits); setAddress(link) } else set(text)
  }
  const add = async () => {
    if (!ready || busy) return
    setError(''); setBusy(true)
    try { const card = await joinByCode(code, address); toast.success(`Added ${card.name}`); closeMachinesSheet() } catch (e) { setError(problemLine(e, { action: 'add that computer' })) } finally { setBusy(false) }
  }
  return <Dialog onClose={closeMachinesSheet} width={480} busy={busy} testId="machines-code-dialog">
    <DialogHeader title="Add with a code" description="Open this on both computers and enter one’s code on the other. On a server, run kybern machines code." onClose={closeMachinesSheet} />
    <DialogBody footer>
      <Field label="Code of the other computer">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <TextField testId="machines-code" label="Code" size="lg" width={110} mono autoFocus value={code} onChange={(value) => fill(value, setCode)} placeholder="123456" onSubmit={() => void add()} />
          <TextField testId="machines-address" label="Address" size="lg" width="100%" shell={{ flexGrow: 1 }} value={address} onChange={(value) => fill(value, setAddress)} placeholder="https://computer.ts.net" onSubmit={() => void add()} />
        </div>
      </Field>
      {own && <Field label="Code of this computer">
        <div testId="machines-shown-code" style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
          <Label color={t.text} size={22} lineHeight={28} weight={600} font={FONT_MONO} style={{ userSelect: 'text' }}>{own.code}</Label>
          <Hint>{own.endpoints[0] ?? 'Other computers can’t reach this one yet.'}</Hint>
        </div>
      </Field>}
      {error && <ErrorText testId="machines-error">{error}</ErrorText>}
    </DialogBody>
    <DialogFooter><Button size="lg" testId="machines-code-back" disabled={busy} onClick={back}>Back</Button><Button testId="machines-add" size="lg" variant="primary" disabled={!ready || busy} busy={busy} onClick={() => void add()}>Add computer</Button></DialogFooter>
  </Dialog>
}
