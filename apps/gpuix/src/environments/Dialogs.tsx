import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { parsePairingInvitation, pairingInvitation, normalizeDaemonUrl } from '../../../../packages/kybern-client/src/address.ts'
import type { Exposure, PairingCreateResult } from '../../../../packages/kybern-client/src/types.ts'
import { Dialog } from '../nav/overlay.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { openConnectSheet, useConnect } from '../connect/store.ts'
import { setExposure, useAccess } from '../settings/access.ts'
import { useSettingsModal } from '../settings/controls.tsx'
import { getClient } from '../state.ts'
import { ink, Label, REDUCED_MOTION, useTheme, tone } from '../ui.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { copyText } from '../transcript/store.ts'
import { asError, errorMessage } from '../../../../packages/kybern-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { toast } from '../shell/toasts.tsx'
import { saveMachine, setupSshEnvironment } from './actions.ts'
import { pairingQrSvg } from './qr.ts'
import { Delete02Icon } from '@hugeicons/core-free-icons'
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { listSshHosts, type BootstrapProgress, type BootstrapStep } from './ssh.ts'
import { FONT_MONO } from '../theme.ts'
import { DialogBody, DialogFooter, DialogHeader, Disclosure, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { Spinner } from '../shell/Connection.tsx'

type Screen = { kind: 'add' | 'pair'; target?: string; name?: string }
let screen: Screen | null = null
const listeners = new Set<() => void>()
export function showEnvironmentDialog(next: Screen | null) { screen = next; for (const listener of listeners) listener() }
export function EnvironmentDialogs() {
  const value = useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn) } }, () => screen)
  if (!value) return null
  const close = () => showEnvironmentDialog(null)
  return <Dialog onClose={close} width={value.kind === 'pair' ? 440 : 512} testId="environment-dialog">
    {value.kind === 'add' ? <EnvironmentForm close={close} target={value.target} name={value.name} /> : <PairPhone close={close} />}
  </Dialog>
}

function EnvironmentForm({ close, target, name }: { close: () => void; target?: string; name?: string }) {
  const initialMode = 'ssh'
  const [selection, setSelection] = useState({ mode: initialMode, previous: initialMode, keyboard: false })
  const [busy, setBusy] = useState(false)
  const { mode } = selection
  const chooser = <EnvironmentChooser {...selection} busy={busy} onChange={(next, keyboard) => setSelection({ mode: next, previous: mode, keyboard })} />
  return mode === 'ssh' ? <SshForm initialTarget={target} initialName={name} close={close} chooser={chooser} busy={busy} setBusy={setBusy} /> : <AddressForm close={close} chooser={chooser} busy={busy} setBusy={setBusy} />
}
/** The desktop's `t-tabs` sliding pill: 478px track, 4px padding, two 233px tabs of 31.5px. */
function EnvironmentChooser({ mode, previous, keyboard, busy, onChange }: { mode: string; previous: string; keyboard: boolean; busy: boolean; onChange: (mode: string, keyboard: boolean) => void }) {
  const t = useTheme()
  return <div role="tablist" aria-label="How to reach the machine" style={{ display: 'flex', position: 'relative', padding: 4, height: 39.5, width: '100%', gap: 4, borderRadius: 10, backgroundColor: t.buttonSecondary }}>
    {/* `t-tabs-pill`: 250 ms smooth-out, by paint. The chooser is remounted with each form, so it starts from where the pill was; the keyboard and Reduce Motion put it in place. */}
    <div paintTransform={PATCHED_NATIVE ? { initial: keyboard || REDUCED_MOTION ? false : { translateX: previous === 'ssh' ? 0 : 237 }, animate: { translateX: mode === 'ssh' ? 0 : 237 }, transition: { duration: DURATION.fast, ease: [...EASE.smoothOut] } } : undefined} style={{ position: 'absolute', top: 4, left: 4 + (PATCHED_NATIVE ? 0 : mode === 'ssh' ? 0 : 237), width: 233, height: 31.5, borderRadius: 8, backgroundColor: t.v('--sidebar-accent-active'), pointerEvents: 'none' }} />
    {[['ssh', 'Over SSH'], ['address', 'Address or invitation']].map(([id, label]) => <div key={id} testId={`environment-tab-${id}`} role="tab" aria-selected={mode === id} tabIndex={busy ? -1 : 0} onClick={() => { if (!busy) onChange(id!, false) }} onKeyDown={e => { if (!busy && (e.key === 'enter' || e.key === 'space')) onChange(id!, true) }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 233, height: 31.5, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}><Label color={mode === id ? t.v('--sidebar-accent-foreground') : tone(t, 0.95)} size={13} lineHeight={19.5}>{label}</Label></div>)}
  </div>
}
const BOOTSTRAP_STEPS: { id: BootstrapStep; label: string }[] = [{ id: 'connect', label: 'Connect over SSH' }, { id: 'install', label: 'Install kybernd' }, { id: 'start', label: 'Start the daemon' }, { id: 'pair', label: 'Pair this device' }]
function SshForm({ close, chooser, busy, setBusy, initialTarget, initialName }: { close: () => void; chooser: ReactNode; busy: boolean; setBusy: (busy: boolean) => void; initialTarget?: string; initialName?: string }) {
  const t = useTheme()
  const [name, setName] = useState(initialName ?? '')
  const [target, setTarget] = useState(initialTarget ?? '')
  const [dataDir, setDataDir] = useState('')
  const [hosts, setHosts] = useState<string[]>([])
  const [advanced, setAdvanced] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const [steps, setSteps] = useState<Partial<Record<BootstrapStep, BootstrapProgress>>>({})
  const [error, setError] = useState<Error | null>(null)
  useEffect(() => { let live = true; void listSshHosts(process.env.KYBERN_SSH_CONFIG).then(found => { if (live) setHosts(found) }); return () => { live = false } }, [])
  const ready = !!target.trim()
  const usual = machineNameFrom(target)
  const submit = async () => {
    if (busy || !ready) return
    setBusy(true); setError(null); setSteps({}); controller.current = new AbortController()
    try {
      const saved = await setupSshEnvironment({ name: name.trim() || usual, target, data_dir: dataDir }, progress => setSteps(old => ({ ...old, [progress.step]: progress })), controller.current.signal)
      toast.success(`Added ${saved.name}`); close()
    }
    catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  // The machines this computer already reaches over SSH, to pick instead of typing.
  const suggestions = hosts.filter(host => host.startsWith(target.trim()) && host !== target.trim()).slice(0, 6)
  const host = target.trim().replace(/^ssh:\/\//, '').replace(/^[^@]*@/, '')
  return <>
    <DialogHeader title="Add computer" onClose={close} />
    <DialogBody footer>
      {chooser}
      <Field label="Computer"><TextField size="lg" width="100%" testId="environment-machine" label="SSH address" autoFocus value={target} onChange={value => setTarget(sshTarget(value))} disabled={busy} placeholder="user@host" onSubmit={() => void submit()} />
        {suggestions.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{suggestions.map(item => <Button key={item} size="sm" testId={`ssh-host-${item}`} onClick={() => setTarget(item)}>{item}</Button>)}</div>}
      </Field>
      <Field label="Name"><TextField size="lg" width="100%" testId="environment-name" label="Name" value={name} onChange={setName} disabled={busy} placeholder={usual || 'Dev server'} onSubmit={() => void submit()} /></Field>
      <Hint>Kybern signs in with your SSH keys and sets itself up there.</Hint>
      <Disclosure testId="environment-advanced" label="Advanced" open={advanced} toggle={() => setAdvanced(!advanced)} />
      {advanced && <Field label="Data directory on that machine (optional)"><TextField size="lg" width="100%" testId="environment-data-dir" label="Data directory on that machine (optional)" value={dataDir} onChange={setDataDir} disabled={busy} placeholder="~/.kybern" onSubmit={() => void submit()} /></Field>}
      {!!Object.keys(steps).length && <div testId="environment-setup-progress" aria-label="Setup progress" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: ink(t, t.variant === 'dark' ? .06 : .08) }}>{BOOTSTRAP_STEPS.map(step => { const state = steps[step.id]?.state ?? 'pending'; return <div key={step.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, marginTop: 2 }}>{state === 'running' ? <Spinner size={13} color={t.text} /> : state === 'done' ? <Icon source={N.check} size={14} color="#10b981" /> : state === 'failed' ? <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.red }} /> : <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: ink(t, .4 * .58) }} />}</div><div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}><Label color={state === 'pending' ? t.textSecondary : t.text} size={13} lineHeight={17.5}>{step.label}</Label>{steps[step.id]?.detail && state !== 'failed' && <Hint>{steps[step.id]!.detail!}</Hint>}</div></div> })}</div>}
      {error && <SshProblem error={error} target={target.trim()} showKeyCommand={!!host} />}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="environment-save" disabled={!ready} busy={busy} onClick={() => void submit()}>{busy ? 'Setting up' : 'Set up and connect'}</Button></DialogFooter>
  </>
}

/** What a machine is called until the person names it: `ana@dev-box.local:2222` → "dev-box". */
export function machineNameFrom(address: string): string {
  const host = address.trim().replace(/^[a-z]+:\/\//i, '').replace(/^[^@/]*@/, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '')
  return /^[\d.]+$|^\[/.test(host) ? host : host.split('.')[0] ?? ''
}
/** A pasted `ssh -p 2222 ana@dev-box` is the machine in it. */
export function sshTarget(text: string): string {
  const command = /^\s*ssh\s+(.+)$/.exec(text)
  if (!command) return text
  const words = command[1]!.trim().split(/\s+/)
  const port = words[words.indexOf('-p') + 1]
  const target = words.find((word, i) => !word.startsWith('-') && !/^-[a-zA-Z]$/.test(words[i - 1] ?? ''))
  return target ? (words.includes('-p') && port ? `${target}:${port}` : target) : text
}

/** `isLoopbackAddress` for the address a user typed, tolerant of scheme-less input. */
function isLoopback(address: string) { return isLoopbackAddress(address.includes('://') ? address : `ws://${address}`) }
function AddressForm({ close, chooser, busy, setBusy }: { close: () => void; chooser: ReactNode; busy: boolean; setBusy: (busy: boolean) => void }) {
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [token, setToken] = useState('')
  const [expectedIdentity, setExpectedIdentity] = useState<string | undefined>(undefined)
  const [advanced, setAdvanced] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [addressError, setAddressError] = useState('')
  const validateAddress = () => {
    try { normalizeDaemonUrl(address); setAddressError(''); return true }
    catch { setAddressError('Enter a machine address, such as https://machine.example.ts.net.'); return false }
  }
  /** Pasting a complete invitation fills the address and the code, like the desktop. */
  const setAddressOrInvitation = (value: string) => {
    setAddressError('')
    const invitation = parsePairingInvitation(value)
    if (invitation) { setAddress(invitation.url); setCode(invitation.code); setToken(''); setExpectedIdentity(invitation.environmentId) }
    else { setAddress(value); setExpectedIdentity(undefined) }
  }
  const usual = machineNameFrom(address)
  const ready = !!address.trim() && (code.length === 6 || !!token.trim())
  const submit = async () => {
    if (busy || !ready || !validateAddress()) return
    setBusy(true); setError(null)
    try {
      const saved = await saveMachine({ name: name.trim() || usual || 'Machine', address, code: code || undefined, token: token || undefined, expectedIdentity })
      toast.success(`Added ${saved.name}`); close()
    } catch (e) {
      setError(asError(e))
    } finally { setBusy(false) }
  }
  return <>
    <DialogHeader title="Add computer" onClose={close} />
    <DialogBody footer>
      {chooser}
      <Field label="Address or pairing invitation"><TextField size="lg" width="100%" testId="environment-address" autoFocus label="Address or pairing invitation" value={address} onChange={setAddressOrInvitation} disabled={busy} invalid={!!addressError} onBlur={() => { if (address.trim()) validateAddress() }} placeholder="https://machine.example.ts.net" onSubmit={() => void submit()} />
        {!!addressError && <ErrorText testId="environment-address-error">{addressError}</ErrorText>}</Field>
      <Field label="Pairing code"><TextField size="lg" width="100%" testId="environment-code" label="Pairing code" value={code} onChange={(value) => { setCode(value.replace(/\D/g, '').slice(0, 6)); setToken('') }} disabled={busy} placeholder="000000" onSubmit={() => void submit()} /></Field>
      <Field label="Name"><TextField size="lg" width="100%" testId="environment-name" label="Name" value={name} onChange={setName} disabled={busy} placeholder={usual || 'Dev server'} onSubmit={() => void submit()} /></Field>
      <Hint>On the other computer, open Settings → Machines and choose Add phone, then Add without GitHub. On a server, run kybern pair.</Hint>
      <Disclosure testId="environment-token-toggle" label="Use an existing device token" open={advanced} toggle={() => setAdvanced(!advanced)} />
      {advanced && <Field label="Device token"><TextField size="lg" width="100%" secure testId="environment-token" label="Device token" value={token} onChange={value => { setToken(value); setCode('') }} disabled={busy} placeholder="Device token" onSubmit={() => void submit()} /></Field>}
      {!!error && <AddMachineProblem error={error} loopback={isLoopback(address)} retry={() => void submit()} />}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="environment-save" disabled={!ready} busy={busy} onClick={() => void submit()}>{busy ? 'Connecting' : 'Save and connect'}</Button></DialogFooter>
  </>
}

export function isLoopbackAddress(address: string) {
  try { const host = new URL(address.trim()).hostname.replace(/^\[|\]$/g, ''); return host === 'localhost' || host === '::1' || /^127\./.test(host) } catch { return false }
}

/** The address another device should use: Tailscale first, then any other reachable endpoint, then the one this device connected with. */
export function suggestedAddress(endpoints: string[], exposure: Exposure | null, profileUrl: string | null | undefined) {
  const remote = endpoints.filter((url) => !isLoopbackAddress(url))
  const tailscale = exposure?.tailscale_ip ? remote.find((url) => url.includes(exposure.tailscale_ip!)) : undefined
  if (tailscale) return tailscale
  if (remote[0]) return remote[0]
  if (profileUrl && !isLoopbackAddress(profileUrl)) return profileUrl
  return ''
}

/**
 * The way to add a phone that needs no account: a code for the phone app, scanned or typed, good for one phone on a network that
 * reaches this computer. It is there as soon as the sheet is, a new one follows when it runs out, and the phone that used it closes it.
 */
function PairPhone({ close }: { close: () => void }) {
  const t = useTheme()
  useSettingsModal(true)
  const [client] = useState(() => getClient()!)
  const { tokens, exposure } = useAccess()
  const [invitation, setInvitation] = useState<PairingCreateResult | null>(null)
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const account = useConnect()
  const create = async (reach = exposure) => {
    setError(null)
    try {
      const next = await client.call('access.pairing.create', {})
      setInvitation(next)
      setAddress(suggestedAddress(next.endpoints, reach, activeEnvironment().local ? null : client.endpoint.url))
    } catch (e) { setError(failure('make a code', e)) }
  }
  useEffect(() => { void create() }, [])
  // The address over Tailscale is known a moment later than the code.
  useEffect(() => { if (invitation && !address) setAddress(suggestedAddress(invitation.endpoints, exposure, activeEnvironment().local ? null : client.endpoint.url)) }, [exposure])
  useEffect(() => {
    if (!invitation) return
    const timer = setTimeout(() => void create(), Math.max(1000, Date.parse(invitation.expires_at) - Date.now()))
    return () => clearTimeout(timer)
  }, [invitation])
  // A new pairing since the code came up is the phone that used it.
  const before = useRef<ReadonlySet<string> | null>(null)
  useEffect(() => {
    if (!invitation) return
    if (!before.current) { before.current = new Set(tokens.map((token) => token.id)); return }
    const since = Date.parse(invitation.expires_at) - PAIRING_MS
    if (tokens.some((token) => !before.current!.has(token.id) && !token.revoked && Date.parse(token.created_at) >= since - 5000)) { toast.success('Phone added'); close() }
  }, [tokens, invitation])
  const link = useMemo(() => { try { return invitation && address && client.info ? pairingInvitation(address, invitation.code, client.info.environment_id) : null } catch { return null } }, [invitation, address, client])
  const reachable = !!address && !isLoopbackAddress(address)
  const qr = useMemo(() => { if (!link || !reachable) return null; try { return pairingQrSvg(link) } catch { return null } }, [link, reachable])
  const turnOn = () => { setBusy(true); void setExposure(true).then((next) => create(next), (e) => setError(failure('change how this computer is reached', e))).finally(() => setBusy(false)) }
  const copy = () => { if (link) { copyText(link); toast('Copied') } }
  return <>
    <DialogHeader title="Add phone" {...(qr ? { description: 'Scan this in the Kybern app.' } : {})} onClose={close} />
    <DialogBody testId="environment-access-body" scroll footer>
      {qr ? <div style={{ display: 'flex', justifyContent: 'center' }}><div role="img" aria-label="Pairing QR code" style={{ width: 200, height: 200, padding: 12, borderRadius: 14, backgroundColor: '#ffffff' }}><svg testId="pairing-qr" source={qr} style={{ width: 176, height: 176, color: '#000000' }} /></div></div>
        : invitation && (exposure?.tailscale_ip && !exposure.tailscale
          ? <ProblemRow tone="info" icon="offline" testId="pairing-reach" title="Phones can’t reach this computer yet" body="Let them connect over Tailscale, which has to run on the phone too." primary={{ label: 'Turn on', testId: 'environment-tailscale', busy, onClick: turnOn }} />
          : <ProblemRow tone="info" icon="offline" testId="pairing-reach" title="Phones can’t reach this computer yet" body="Start Tailscale on both, or enter an address that leads to this computer." />)}
      {invitation && <div style={{ display: 'flex', gap: 12 }}>
        <Field label="Code"><div testId="pairing-code" style={{ display: 'flex', alignItems: 'center', height: 32 }}><Label color={t.text} size={18} lineHeight={24} weight={600} font={FONT_MONO} style={{ userSelect: 'text' }}>{invitation.code}</Label></div></Field>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}><Field label="Address"><TextField size="lg" width="100%" testId="pairing-address" label="Address" value={address} onChange={setAddress} placeholder="https://computer.example.ts.net" /></Field></div>
      </div>}
      {!invitation && !error && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 200 }}><Spinner size={20} color={t.textSecondary} /></div>}
      {!!error && <ProblemLine error={error.error} action={error.action} retry={() => void create()} testId="environment-access-error" />}
    </DialogBody>
    <DialogFooter>
      {account?.allowed && !account.account && <Button size="lg" variant="ghost" testId="pairing-use-github" onClick={() => { close(); openConnectSheet('phone') }}>Add with GitHub</Button>}
      <div style={{ flexGrow: 1 }} />
      <Button size="lg" icon="copy" testId="pairing-copy" disabled={!link || !reachable} onClick={copy}>Copy invitation</Button>
    </DialogFooter>
  </>
}
/** How long a pairing code lasts (`access.rs`). */
const PAIRING_MS = 10 * 60_000

/** Adding over SSH failed. A refused key gets its own fix (the `ssh-copy-id` line to run); anything else is worded by `describeProblem`. */
export function SshProblem({ error, target, showKeyCommand }: { error: Error; target: string; showKeyCommand: boolean }) {
  const t = useTheme()
  const refused = /Permission denied|publickey|ssh-copy-id/i.test(errorMessage(error))
  if (!refused) return <div testId="environment-setup-error"><ProblemLine error={error} action="add this machine over SSH" /></div>
  return <div testId="environment-setup-error" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
    <ProblemRow tone="warning" icon="lock" title="That machine didn’t accept your SSH key" body={showKeyCommand ? 'Copy your key to it with the command below, then try again.' : 'Copy your key to it with ssh-copy-id, then try again.'} detail={errorMessage(error)} testId="environment-setup-problem" />
    {showKeyCommand && <Label color={t.text} size={13} lineHeight={21.125} font={FONT_MONO}>{`ssh-copy-id ${target}`}</Label>}
  </div>
}

/** Adding a machine by address failed: an address on the other machine's own loopback or one that cannot be reached has a clearer sentence than the transport error. */
export function AddMachineProblem({ error, loopback, retry }: { error: Error; loopback: boolean; retry: () => void }) {
  const unreachable = /error sending request|connection refused|timed out|Unable to connect|ConnectionRefused|fetch failed|Unable to reach/i.test(errorMessage(error))
  if (unreachable && loopback) return <ProblemRow tone="warning" icon="alert" title="That address only works on the other machine" body="It points at the other machine's own loopback address. For a daemon that listens on 127.0.0.1, add it over SSH instead, or bind it to an address this device can reach." detail={errorMessage(error)} testId="environment-save-error" />
  if (unreachable) return <ProblemRow tone="neutral" icon="offline" title="Can’t reach that machine" body="Check its address and network connection, then try again." primary={{ label: 'Try again', onClick: retry }} detail={errorMessage(error)} testId="environment-save-error" />
  return <div testId="environment-save-error"><ProblemLine error={error} action="add this machine" retry={retry} /></div>
}
