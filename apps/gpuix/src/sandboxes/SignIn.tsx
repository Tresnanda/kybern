// Signing in to an agent for sandboxes. Claude Code: a page in the browser, or a token or key somebody already has. Antigravity: Google's
// page in the browser, or an API key. Codex: one of the ChatGPT accounts of this computer (`AccountStep.tsx`), or an API key. The others:
// an API key. The sheet closes by itself when it worked: the row behind it says so, and where there is none, a toast does.
import { useEffect, useRef, useState } from 'react'
import { grokBuildKeyVariable } from '../../../../packages/kybern-client/src/grokBuild.ts'
import { keyVariableName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { ProviderKind, SandboxSignInFlow } from '../../../../packages/kybern-client/src/types.ts'
import { Field, Hint } from '../kit/Dialog.tsx'
import { TextField } from '../kit/Field.tsx'
import { Select } from '../kit/Select.tsx'
import { openQuietly } from '../platform/os.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { PROVIDER_LABEL } from '../shared/lib/format.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { machineName } from '../machines/ThreadMachine.tsx'
import { useTheme } from '../ui.tsx'
import { AccountStep } from './AccountStep.tsx'
import { PasteButton, SecretStep } from './SecretStep.tsx'
import { RadioRow } from '../kit/RadioRow.tsx'
import { resolveAction } from '../problems/actions.ts'
import { describe } from '../problems/describe.ts'
import { close, IN_BROWSER, SheetProblem, SheetStep, USE_BROWSER, WaitingLine, type SheetAction } from './sheetParts.tsx'
import { choosePlan, leaveAgentSignIn, sandboxSourceOf, setAgentKey, showSandboxSheet, startAgentSignIn, submitSignInCode, useSandboxes, useSandboxSource, type SandboxHome, type SandboxSheet } from './store.ts'

const ABOUT_SIGN_IN = 'Agents in your sandboxes can read this sign-in.'
const WITH_GOOGLE = 'Sign in with Google'
const ABOUT_KEY = 'Agents in your sandboxes can read this key.'

export function SignIn({ sheet }: { sheet: Extract<SandboxSheet, { kind: 'sign_in' }> }) {
  // The machine whose sandboxes use it: the one that keeps the thread, else this computer.
  const { agent, machineId: home } = sheet
  const name = PROVIDER_LABEL[agent] ?? agent
  const methods = useSandboxSource(home).signIns.find((item) => item.agent === agent)?.methods ?? []
  const [paste, setPaste] = useState(sheet.method === 'api_key')
  const done = () => {
    close()
    if (!sheet.row) toast.success(`${name} is signed in for sandboxes`)
  }
  const key = methods.includes('api_key')
  if (methods.includes('account')) {
    if (key && paste) return <KeyStep agent={agent} name={name} home={home} onDone={done} other={{ label: 'Use an account instead', testId: 'sandbox-agent-key-account', onClick: () => setPaste(false) }} />
    return <AccountStep agent={agent} home={home} onDone={done} other={key ? { label: 'Paste API key', testId: 'sandbox-account-key', onClick: () => setPaste(true) } : undefined} />
  }
  if (!methods.includes('browser')) return <KeyStep agent={agent} name={name} home={home} onDone={done} />
  const token = methods.includes('setup_token')
  const google = agent === 'antigravity'
  if (google && key && paste) return <KeyStep agent={agent} name={name} home={home} onDone={done} other={{ label: `${WITH_GOOGLE} instead`, testId: 'sandbox-agent-key-browser', onClick: () => setPaste(false) }} />
  const title = `Sign in to ${name} for sandboxes`
  if (!paste) return <BrowserStep sheet={sheet} name={name} title={title} start={google ? WITH_GOOGLE : IN_BROWSER} onDone={done} other={token ? key ? 'Paste token or key' : 'Paste token' : key ? 'Paste API key' : undefined} onOther={() => setPaste(true)} />
  // Which of the two it is, the daemon sees from its form.
  return <SecretStep
    key="paste" testId="sandbox-agent-key" title={title} description={ABOUT_SIGN_IN}
    label={token ? key ? 'Token or API key' : 'Token' : 'API key'} placeholder={token ? 'sk-ant-…' : undefined}
    hint={token ? `From claude setup-token${key ? ' or the Claude Console' : ''}` : undefined}
    action="Sign in" doing={`sign in to ${name}`} other={{ label: USE_BROWSER, testId: 'sandbox-agent-key-browser', onClick: () => setPaste(false) }}
    save={async (value) => { await setAgentKey(agent, value, undefined, home); done() }}
  />
}

function KeyStep({ agent, name, home, other, onDone }: { agent: ProviderKind; name: string; home: SandboxHome; other?: SheetAction; onDone: () => void }) {
  // As it was when the sheet opened.
  const [before] = useState(() => sandboxSourceOf(home).signIns.find((item) => item.agent === agent))
  const variables = before?.key_variables ?? []
  const source = before?.status === 'signed_in' && before.source?.kind === 'api_key' ? before.source : undefined
  const [variable, setVariable] = useState(source?.variable ?? variables[0] ?? '')
  // A Grok, Cursor or xAI key all sign Grok Build in, and the key itself says which it is.
  const grok = agent === 'cursor'
  const several = variables.length > 1 && !grok
  const variableOf = (key: string) => { const own = grok ? grokBuildKeyVariable(key) : several ? variable : ''; return variables.includes(own) ? own : undefined }
  return <SecretStep
    testId="sandbox-agent-key" title={source ? `Replace the API key for ${name}` : `Add an API key for ${name}`} description={ABOUT_KEY}
    label="API key" action={source ? 'Replace key' : 'Add key'} doing={`save the ${name} key`} other={other}
    before={several ? <Field label="Provider">
      <Select testId="sandbox-agent-key-provider" label="Provider" value={variable} onValueChange={setVariable} options={variables.map((value) => ({ value, label: keyVariableName(value) }))} width={408} />
    </Field> : undefined}
    save={async (key) => { await setAgentKey(agent, key, variableOf(key), home); onDone() }}
  />
}

const moving = (flow: SandboxSignInFlow | null) => !flow || flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'checking' || flow.phase === 'choosing'
/** The program that signs in isn't there or is too old: the sheet's main button gets it instead of trying again. */
const NEEDS_SETUP: ReadonlySet<string> = new Set(['tool_missing', 'update_needed'])

/** A page in the browser, which finishes by itself on this computer and ends with a code on another. */
function BrowserStep({ sheet, name, title, start: startLabel, other, onOther, onDone }: { sheet: Extract<SandboxSheet, { kind: 'sign_in' }>; name: string; title: string; start: string; other?: string; onOther: () => void; onDone: () => void }) {
  const t = useTheme()
  const { agent, machineId: home } = sheet
  const flow = useSandboxes((s) => (s.flow?.agent === agent ? s.flow : null))
  const [started, setStarted] = useState(false)
  // Another machine's page can't finish on this one: it ends with a code.
  const [elsewhere, setElsewhere] = useState(!activeEnvironment().local || !!home)
  const [problem, setProblem] = useState<Failure | null>(null)
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  // The code that was checked last. Its answer counts until the field has another one.
  const [sent, setSent] = useState('')
  const opened = useRef<{ flow: string; page: string } | null>(null)
  const page = elsewhere ? flow?.page : flow?.local_page ?? flow?.page
  // The page opens by itself once per sign-in, as soon as it has an address.
  useEffect(() => {
    if (flow?.phase === 'waiting' && page && opened.current?.flow !== flow.id) open(page)
  }, [flow, page]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (flow?.phase === 'signed_in') onDone() }, [flow?.phase]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => leaveAgentSignIn(), [])
  const open = (url: string) => {
    opened.current = { flow: flow?.id ?? '', page: url }
    if (rejected) setCode('')
    openQuietly(url)
  }
  const start = async () => {
    setStarted(true); setProblem(null); setCode('')
    try { await startAgentSignIn(agent, home) } catch (error) { setProblem(failure(`sign in to ${name}`, error)); setStarted(false) }
  }
  const send = async () => {
    const value = code.trim()
    if (!flow || !value || sending) return
    setSending(true); setProblem(null); setSent(code)
    try { await submitSignInCode(flow.id, value) } catch (error) { setProblem(failure('check the code', error)) } finally { setSending(false) }
  }
  const going = started && moving(flow)
  const waits = going && flow?.phase === 'waiting'
  const checking = sending || flow?.phase === 'checking'
  // The field stays while its code is checked.
  const asksCode = going && !!flow && (waits ? elsewhere || !flow.local_page : checking && !!code)
  const failed = problem ?? (flow?.phase === 'failed' ? { error: { data: { problem: flow.problem } }, action: `sign in to ${name}` } : null)
  const rejected = !!flow?.code_rejected && !!code && code === sent
  // A refused code can use up its page.
  const newPage = rejected && !!page && opened.current?.page !== page
  const machine = home ? machineName(home) : undefined
  const setup = failed && setupOf(failed.error, home, () => showSandboxSheet(sheet))
  const second = newPage ? undefined : waits && page
    // On this computer the page finishes by itself. Where it can't, the other page ends with a code.
    ? asksCode || !flow.page ? { label: 'Open page again', testId: 'sandbox-sign-in-reopen', onClick: () => open(page) }
      : { label: 'Use a code instead', testId: 'sandbox-sign-in-elsewhere', onClick: () => { setElsewhere(true); open(flow.page!) } }
    : !going && other ? { label: other, testId: 'sandbox-sign-in-paste-key', onClick: onOther } : undefined
  if (going && flow?.phase === 'choosing') return <PlanStep flow={flow} name={name} />
  return <SheetStep
    testId="sandbox-sign-in" title={title}
    description={asksCode ? 'Approve the sign-in on the page that opened, then paste the code it shows.' : waits ? 'Approve the sign-in on the page that opened.' : failed ? undefined : ABOUT_SIGN_IN}
    other={second}
    primary={newPage ? { label: 'Open page again', testId: 'sandbox-sign-in-reopen', page: true, onClick: () => open(page) }
      : asksCode ? { label: 'Continue', testId: 'sandbox-sign-in-send', busy: checking, disabled: !code.trim() || rejected, onClick: () => void send() }
      : going ? undefined
        : setup ? { label: setup.label, testId: 'sandbox-sign-in-setup', focus: true, onClick: () => { close(); setup.onClick() } }
        : { label: failed ? 'Try again' : startLabel, testId: failed ? 'sandbox-sign-in-again' : 'sandbox-sign-in-start', page: !failed, focus: true, onClick: () => void start() }}
  >
    {!going && !failed ? undefined : <>
      {asksCode ? <Field label="Code">
        <TextField
          testId="sandbox-sign-in-code" label="Code" mono autoFocus width="100%" value={code} disabled={checking} invalid={rejected}
          {...{ spellcheck: false, autocomplete: 'off' }} onChange={(next) => { setCode(next); setProblem(null) }} onSubmit={() => void send()}
          trailing={code ? undefined : <PasteButton testId="sandbox-sign-in-paste" onText={setCode} />}
        />
        {rejected && <div role="alert"><Hint color={t.red}>{newPage ? 'That code didn’t work. Get a new one from the page.' : 'That code didn’t work. Copy it from the page again.'}</Hint></div>}
      </Field>
        : going && <WaitingLine testId="sandbox-sign-in-waiting" status={checking ? 'Checking the sign-in…' : waits ? 'Waiting for your approval…' : 'Opening the page…'} />}
      {failed && <SheetProblem problem={setup ? { ...failed, action: 'sign in' } : failed} machine={machine} testId="sandbox-sign-in-problem" />}
    </>}
  </SheetStep>
}

/** The button that gets the program the sign-in needs, on the machine that signs in; the sheet comes back when that is done. */
function setupOf(error: unknown, home: SandboxHome, done: () => void) {
  const view = describe(error, { action: 'sign in' })
  return NEEDS_SETUP.has(view.kind) ? resolveAction(view.action, { machineId: home, done }) : null
}

/** The account has several plans, and each has its own limits or bill. */
function PlanStep({ flow, name }: { flow: SandboxSignInFlow; name: string }) {
  const [picked, setPicked] = useState(0)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Failure | null>(null)
  const use = async () => {
    setBusy(true); setProblem(null)
    try { await choosePlan(flow.id, picked) } catch (error) { setProblem(failure('use this plan', error)); setBusy(false) }
  }
  return <SheetStep testId="sandbox-plan" title={`Choose a plan for ${name}`} primary={{ label: 'Use plan', testId: 'sandbox-plan-use', focus: true, busy, onClick: () => void use() }}>
    <div role="radiogroup" aria-label="Plan" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {(flow.plans ?? []).map((plan, at) => <RadioRow key={at} testId={`sandbox-plan-${at}`} checked={at === picked} title={plan} onSelect={() => setPicked(at)} />)}
    </div>
    {problem && <SheetProblem problem={problem} testId="sandbox-plan-problem" />}
  </SheetStep>
}
