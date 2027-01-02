// Settings → Machines, the account: one row with its name, or the way to sign in, and its sheet. What is on it stands in the lists above,
// where a computer or phone of the account looks like any other.
import { useState } from 'react'
import { GithubIcon } from '@hugeicons/core-free-icons'
import { CONNECT_SETTINGS_ACTION, CONNECT_SIGN_IN_ACTION } from '../../../../packages/kybern-client/src/problems.ts'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { deleteConnectAccount, openConnectSheet, setConnect, signOutOfConnect, useConnect, useFreshConnect } from '../connect/store.ts'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText } from '../kit/Dialog.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Switch } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, Menu, MenuItem } from '../nav/overlay.tsx'
import { describe, problemLine } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { SheetRows } from '../kit/SheetRows.tsx'
import { OpenRow, Row, Section, useSettingsModal } from './controls.tsx'
import { closeMachinesSheet, openMachinesSheet } from './machinesSheet.ts'
import { RowDetail } from './type.tsx'
import { useTheme } from '../ui.tsx'

const GITHUB = glyph(GithubIcon)
const allowHere = (allowed: boolean) => setConnect({ allowed }).catch((error) => toastProblem(error, { action: `turn ${allowed ? 'on' : 'off'} Kybern Connect` }))

/** `first`: nothing else reaches this computer yet, so signing in is what this page is for. */
export function AccountSection({ first }: { first: boolean }) {
  const t = useTheme()
  const status = useConnect()
  useFreshConnect()
  if (!status) return null
  const open = () => openMachinesSheet({ kind: 'account' })
  return <Section title="Kybern Connect">
    {status.problem && status.allowed && <StatusProblem key="problem" status={status} />}
    {!status.allowed ? <OpenRow key="off" testId="connect-account" title="Off on this computer" onOpen={open} />
      : status.account ? <OpenRow key="account" testId="connect-account" title={status.account.login} lead={<Icon source={GITHUB} size={18} color={t.text} />} {...(status.state === 'connecting' && !status.problem ? { detail: <RowDetail>Connecting…</RowDetail> } : {})} onOpen={open} />
        : <Row key="sign-in" title="Reach your computers from anywhere" description="Only your devices can read what’s sent.">
          {status.sign_in
            ? <Button testId="connect-show-code" onClick={() => openConnectSheet('sign-in')}>Show code</Button>
            : <Button testId="connect-sign-in" variant={first ? 'primary' : 'secondary'} icon={GITHUB} onClick={() => openConnectSheet('sign-in')}>Continue with GitHub</Button>}
          <Menu testId="connect-more" align="end" minWidth={200} trigger={() => <IconButton label="More for Kybern Connect" icon={N.ellipsis} />}>
            <MenuItem id="off" testId="connect-turn-off" label="Turn off on this computer" onSelect={() => void allowHere(false)} />
          </Menu>
        </Row>}
  </Section>
}

export function AccountSheet({ status }: { status: ConnectStatus }) {
  useSettingsModal(true)
  const [leaving, setLeaving] = useState<Leaving | null>(null)
  const [busy, setBusy] = useState(false)
  const approve = (require_approval: boolean) => {
    setBusy(true)
    void setConnect({ require_approval }).catch((error) => toastProblem(error, { action: 'change who needs approval' })).finally(() => setBusy(false))
  }
  const signedIn = status.allowed && !!status.account
  if (leaving) return <LeaveDialog leaving={leaving} login={status.account?.login ?? ''} onClose={closeMachinesSheet} />
  return <Dialog onClose={closeMachinesSheet} width={480} testId="account-sheet">
    <DialogHeader title="Kybern Connect" {...(status.account ? { description: `${status.account.login} on GitHub` } : {})} onClose={closeMachinesSheet} />
    <DialogBody footer={signedIn}>
      <SheetRows>
        {signedIn && <Row key="approval" title="Require approval for new devices"><Switch aria-label="Require approval for new devices" testId="connect-approval" checked={status.require_approval} disabled={busy} onCheckedChange={approve} /></Row>}
        <Row key="here" title="Use on this computer"><Switch aria-label="Use on this computer" testId="connect-allow-here" checked={status.allowed} onCheckedChange={(allowed) => void allowHere(allowed)} /></Row>
      </SheetRows>
    </DialogBody>
    {signedIn && <DialogFooter>
      <Button size="lg" variant="ghost" danger testId="connect-delete" onClick={() => setLeaving('delete')}>Delete account…</Button>
      <div style={{ flexGrow: 1 }} />
      <Button size="lg" testId="connect-sign-out" onClick={() => setLeaving('sign-out')}>Sign out…</Button>
    </DialogFooter>}
  </Dialog>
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
