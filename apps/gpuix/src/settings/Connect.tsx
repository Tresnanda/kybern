// Settings › Machines › Kybern Connect: the account, the phones on it and the one switch. Its computers are no second list: they stand with
// the other machines above (`Machines.tsx`), where one that is only on the account looks like any other.
import { useState } from 'react'
import { GithubIcon, SmartPhone01Icon } from '@hugeicons/core-free-icons'
import { CONNECT_SETTINGS_ACTION, CONNECT_SIGN_IN_ACTION } from '../../../../packages/kybern-client/src/problems.ts'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { deviceDetail } from '../connect/model.ts'
import { askToRemove } from '../connect/Notices.tsx'
import { deleteConnectAccount, openConnectSheet, setConnect, signOutOfConnect, useConnect, useFreshConnect } from '../connect/store.ts'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText } from '../kit/Dialog.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Switch } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { describe, problemLine } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { useTheme } from '../ui.tsx'
import { Row, Section, useSettingsModal } from './controls.tsx'

const GITHUB = glyph(GithubIcon)
const PHONE = glyph(SmartPhone01Icon)

export function ConnectSection() {
  const status = useConnect()
  useFreshConnect()
  const [leaving, setLeaving] = useState<Leaving | null>(null)
  if (!status) return null
  return <>
    {!status.allowed
      ? <Section title="Kybern Connect"><Row title="Off on this computer"><Button testId="connect-allow-here" onClick={() => void allowHere(true)}>Turn on</Button></Row></Section>
      : status.account ? <SignedIn status={status} onLeave={setLeaving} /> : <SignedOut status={status} />}
    {leaving && <LeaveDialog leaving={leaving} login={status.account?.login ?? ''} onClose={() => setLeaving(null)} />}
  </>
}

const allowHere = (allowed: boolean) => setConnect({ allowed }).catch((error) => toastProblem(error, { action: `turn ${allowed ? 'on' : 'off'} Kybern Connect` }))

function SignedOut({ status }: { status: ConnectStatus }) {
  return <Section title="Kybern Connect">
    {status.problem && <StatusProblem key="problem" status={status} />}
    <Row key="sign-in" title="Reach this computer from anywhere" description="Only your devices can read what’s sent.">
      {status.sign_in
        ? <Button testId="connect-show-code" onClick={() => openConnectSheet('sign-in')}>Show code</Button>
        : <Button testId="connect-sign-in" variant="primary" icon={GITHUB} onClick={() => openConnectSheet('sign-in')}>Continue with GitHub</Button>}
      <Menu testId="connect-more" align="end" minWidth={200} trigger={() => <IconButton label="More for Kybern Connect" icon={N.ellipsis} />}>
        <MenuItem id="off" testId="connect-turn-off" label="Turn off on this computer" onSelect={() => void allowHere(false)} />
      </Menu>
    </Row>
  </Section>
}

function SignedIn({ status, onLeave }: { status: ConnectStatus; onLeave: (leaving: Leaving) => void }) {
  const t = useTheme()
  const [busy, setBusy] = useState(false)
  const approve = (require_approval: boolean) => {
    setBusy(true)
    void setConnect({ require_approval }).catch((error) => toastProblem(error, { action: 'change who needs approval' })).finally(() => setBusy(false))
  }
  const phone = <Icon source={PHONE} size={18} color={t.iconTertiary} />
  return <Section title="Kybern Connect">
    {status.problem && <StatusProblem key="problem" status={status} />}
    <Row key="account" testId="connect-account" title={status.account!.login} lead={<Icon source={GITHUB} size={18} color={t.text} />} {...(status.state === 'connecting' && !status.problem ? { status: 'Connecting…' } : {})}>
      <Button testId="connect-add-phone" icon={N.plus} onClick={() => openConnectSheet('phone')}>Add a phone</Button>
      <Menu testId="connect-more" align="end" minWidth={200} trigger={() => <IconButton label="More for Kybern Connect" icon={N.ellipsis} />}>
        <MenuItem id="off" testId="connect-turn-off" label="Turn off on this computer" onSelect={() => void allowHere(false)} />
        <MenuItem id="out" testId="connect-sign-out" label="Sign out…" onSelect={() => onLeave('sign-out')} />
        <MenuSeparator />
        <MenuItem id="delete" testId="connect-delete" label="Delete account…" destructive onSelect={() => onLeave('delete')} />
      </Menu>
    </Row>
    {/* One that waits is asked about in its card (`Notices.tsx`). */}
    {status.devices.filter((device) => !status.waiting.some((other) => other.device_id === device.id)).map((device) => <Row key={device.id} testId={`connect-device-${device.id}`} lead={phone} title={device.name} description={deviceDetail(device)}>
      <Button testId={`connect-remove-${device.id}`} size="sm" variant="ghost" label={`Remove ${device.name}`} onClick={() => askToRemove({ kind: 'device', id: device.id, name: device.name })}>Remove</Button>
    </Row>)}
    <Row key="approval" title="Require approval for new devices"><Switch aria-label="Require approval for new devices" testId="connect-approval" checked={status.require_approval} disabled={busy} onCheckedChange={approve} /></Row>
  </Section>
}

/** What keeps Connect from working, with the button that helps, unless the page has it already: this is Settings, and signed out the row below signs in. */
function StatusProblem({ status }: { status: ConnectStatus }) {
  const view = describe({ data: { problem: status.problem } }, { action: 'use Kybern Connect' })
  const { action, secondary, ...rest } = view
  const here = (item: typeof action) => (item?.id === CONNECT_SETTINGS_ACTION || (item?.id === CONNECT_SIGN_IN_ACTION && !status.account) ? undefined : item)
  // `problemProps` asks the service again first; without an account the sign-in is what is tried again.
  const retry = () => { if (!status.account) openConnectSheet('sign-in') }
  const shown = { ...rest, ...(here(action) ? { action: here(action)! } : {}), ...(here(secondary) ? { secondary: here(secondary)! } : {}) }
  return <div style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}><ProblemRow flush {...problemProps(shown, { retry }, 'connect-problem')} /></div>
}

// ---- leaving ----

type Leaving = 'sign-out' | 'delete'
const LEAVE: Record<Leaving, { title: string; body: (login: string) => string; button: string; run: () => Promise<void>; action: string }> = {
  'sign-out': {
    title: 'Sign out on this computer?', button: 'Sign out', run: signOutOfConnect, action: 'sign out',
    body: () => 'Your phones and other computers can’t reach it through Kybern Connect any more. Devices you paired directly stay connected.',
  },
  delete: {
    title: 'Delete your Kybern Connect account?', button: 'Delete account', run: deleteConnectAccount, action: 'delete the account',
    body: (login) => `Kybern Connect deletes what it keeps about ${login}, and your phones lose access to all your computers. Your projects and threads stay on them.`,
  },
}

function LeaveDialog({ leaving, login, onClose }: { leaving: Leaving; login: string; onClose: () => void }) {
  const copy = LEAVE[leaving]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useSettingsModal(true)
  const run = async () => {
    setBusy(true); setError('')
    try { await copy.run(); onClose() } catch (e) { setError(problemLine(e, { action: copy.action })); setBusy(false) }
  }
  return <Dialog onClose={onClose} width={440} busy={busy} testId="connect-leave-dialog">
    <DialogHeader title={copy.title} description={copy.body(login)} onClose={onClose} />
    {error && <DialogBody><ErrorText testId="connect-leave-error">{error}</ErrorText></DialogBody>}
    <DialogFooter><Button size="lg" onClick={onClose}>Cancel</Button><Button size="lg" variant={leaving === 'delete' ? 'destructive' : 'primary'} testId="connect-leave-confirm" busy={busy} onClick={() => void run()}>{copy.button}</Button></DialogFooter>
  </Dialog>
}
