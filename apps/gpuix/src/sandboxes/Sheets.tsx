// What opens over the window for sandboxes: a new one, connecting a service, signing in to an agent, limited GitHub access, and the two
// questions before something is taken away. One host (`SandboxDialogs`, in `App.tsx`); the setup dialog stays under a sheet
// that one of its steps opened.
import { useState } from 'react'
import { disconnectServiceCopy, sandboxServiceFacts, sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { useSettingsModal } from '../settings/controls.tsx'
import { toastProblem } from '../problems/toast.ts'
import { deleteSandbox, deleteUnused, type SandboxThread } from './actions.ts'
import { NewIphone } from './NewIphone.tsx'
import { NewSandbox } from './NewSandbox.tsx'
import { runHere } from './recover.ts'
import { BrowserConnect } from './BrowserConnect.tsx'
import { SetupDialog } from './Setup.tsx'
import { SignIn } from './SignIn.tsx'
import { SecretStep } from './SecretStep.tsx'
import { close, SandboxSheetFrame, USE_BROWSER } from './sheetParts.tsx'
import { connectService, disconnectService, getSandboxes, sandboxHomeOf, setGithubToken, useSandboxes, useSandboxesOn, type SandboxSheet } from './store.ts'

export function SandboxDialogs() {
  const here = useSandboxesOn()
  const sheet = useSandboxes((s) => s.sheet)
  const setup = useSandboxes((s) => s.setup)
  // A sheet about another machine's sandbox opens on a computer that has none of its own.
  const shown = here || (!!sheet && elsewhere(sheet))
  useSettingsModal(shown && (!!sheet || (here && !!setup)))
  if (!shown) return null
  return <>
    {here && setup && <SetupDialog then={setup.then} />}
    {sheet && <Sheet key={keyOf(sheet)} sheet={sheet} />}
  </>
}

const elsewhere = (sheet: SandboxSheet) => (sheet.kind === 'new' || sheet.kind === 'new_iphone' ? true : sheet.kind === 'sign_in' ? !!sheet.machineId : sheet.kind === 'delete' || sheet.kind === 'leave_unsaved' ? !!sandboxHomeOf(sheet.thread as SandboxThread) : sheet.kind === 'delete_unused' ? !!sandboxHomeOf(sheet.item) : false)

const keyOf = (sheet: SandboxSheet) => (sheet.kind === 'connect' || sheet.kind === 'disconnect' ? `${sheet.kind}:${sheet.service}` : sheet.kind === 'sign_in' ? `${sheet.kind}:${sheet.agent}` : sheet.kind === 'delete' ? `${sheet.kind}:${sheet.thread.id}:${sheet.ask.body}` : sheet.kind)

function Sheet({ sheet }: { sheet: SandboxSheet }) {
  switch (sheet.kind) {
    case 'new_iphone': return <SandboxSheetFrame testId="sandbox-new" width={480}><NewIphone {...sheet} /></SandboxSheetFrame>
    case 'new': return <SandboxSheetFrame testId="sandbox-new" width={480}><NewSandbox system={sheet.system} /></SandboxSheetFrame>
    case 'connect': return <SandboxSheetFrame testId="sandbox-connect"><Connect service={sheet.service} /></SandboxSheetFrame>
    case 'sign_in': return <SandboxSheetFrame testId="sandbox-sign-in"><SignIn sheet={sheet} /></SandboxSheetFrame>
    case 'github_token': return <SandboxSheetFrame testId="sandbox-github"><LimitGithub /></SandboxSheetFrame>
    case 'disconnect': return <DisconnectDialog sheet={sheet} />
    case 'delete': return <Confirm testId="sandbox-delete" {...sheet.ask} onConfirm={() => void deleteSandbox(sheet.thread, sheet.ask.params)} />
    case 'delete_unused': return <Confirm testId="sandbox-delete" {...sheet.ask} onConfirm={() => void deleteUnused(sheet.item)} />
    case 'leave_unsaved': return <Confirm testId="sandbox-leave-unsaved" {...sheet.ask} onConfirm={() => void runHere(sheet.thread, true)} />
  }
}

// ---- a service ----

function Connect({ service }: { service: string }) {
  const facts = sandboxServiceFacts(service)
  const name = sandboxServiceName(service)
  const inBrowser = useSandboxes((s) => s.services.some((item) => item.id === service && item.connects_in_browser))
  // As it was when the sheet opened: being connected closes it.
  const [again] = useState(() => getSandboxes().services.some((item) => item.id === service && item.connected))
  const [withKey, setWithKey] = useState(false)
  const about = again ? undefined : `Sandboxes are billed to your ${name} account.`
  if (inBrowser && !withKey) return <BrowserConnect service={service} title={again ? `Connect ${name} again` : `Connect ${name}`} about={about} onKey={() => setWithKey(true)} />
  const replace = again && !inBrowser
  return <SecretStep
    testId="sandbox-connect" title={replace ? `Replace the ${name} key` : again ? `Connect ${name} again` : `Connect ${name}`} description={about}
    label="API key" placeholder={facts?.keyExample} hint={facts?.keyPage ? `Get a key at ${name}` : undefined} page={facts?.keyPage} action={replace ? 'Replace key' : 'Connect'} doing={`connect ${name}`}
    other={inBrowser ? { label: USE_BROWSER, testId: 'sandbox-connect-browser', onClick: () => setWithKey(false) } : undefined}
    save={async (key) => { await connectService(service, key); close() }}
  />
}

function DisconnectDialog({ sheet }: { sheet: Extract<SandboxSheet, { kind: 'disconnect' }> }) {
  const name = sandboxServiceName(sheet.service)
  const copy = disconnectServiceCopy(name, sheet.titles)
  const leave = () => void disconnectService(sheet.service, true).catch((error) => { close(); toastProblem(error, { action: `disconnect ${name}` }) })
  return <Confirm testId="sandbox-disconnect" title={copy.title} body={copy.body} confirm={copy.confirm} onConfirm={leave} />
}

function Confirm({ title, body, confirm, onConfirm, testId }: { title: string; body: string; confirm: string; onConfirm: () => void; testId: string }) {
  const [open, setOpen] = useState(true)
  return <AlertDialog open={open} onOpenChange={(next) => { if (!next) { setOpen(false); close() } }} width={420} testId={testId}>
    <AlertDialogHeader>
      <AlertDialogTitle>{title}</AlertDialogTitle>
      <AlertDialogDescription>{body}</AlertDialogDescription>
    </AlertDialogHeader>
    <AlertDialogFooter>
      <AlertDialogClose variant="secondary" testId={`${testId}-cancel`}>Cancel</AlertDialogClose>
      <AlertDialogClose variant="destructive" testId={`${testId}-confirm`} onClick={onConfirm}>{confirm}</AlertDialogClose>
    </AlertDialogFooter>
  </AlertDialog>
}

// ---- GitHub ----

function LimitGithub() {
  return <SecretStep
    testId="sandbox-github" title="Limit GitHub access" description="Sandboxes then use this token instead of your GitHub login."
    label="GitHub token" placeholder="github_pat_…" hint="Make a token at GitHub" page="https://github.com/settings/personal-access-tokens/new" action="Add token" doing="save the GitHub token"
    save={async (token) => { await setGithubToken(token); close() }}
  />
}
