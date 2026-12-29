// Connecting a service in the browser, without a key to copy: the person approves Kybern on the service's own page. The daemon
// asks and waits (`sandboxes.connect.*`); the page opens on the computer the person is at. Pasting a key stays the second way.
import { useEffect, useRef, useState } from 'react'
import { sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { RADIUS, useControls } from '../kit/controls.ts'
import { openQuietly } from '../platform/os.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { close, IN_BROWSER, SheetProblem, SheetStep, WaitingLine } from './sheetParts.tsx'
import { leaveConnecting, startConnecting, useSandboxes } from './store.ts'

export function BrowserConnect({ service, title, about, onKey }: { service: string; title: string; about: string | undefined; onKey: () => void }) {
  const name = sandboxServiceName(service)
  const flow = useSandboxes((s) => (s.connecting?.service === service ? s.connecting : null))
  const [started, setStarted] = useState(false)
  const [problem, setProblem] = useState<Failure | null>(null)
  const opened = useRef<string | null>(null)
  const page = flow?.phase === 'waiting' ? flow.page : undefined
  // It opens by itself once per request, as soon as it has an address.
  useEffect(() => {
    if (!flow || !page || opened.current === flow.id) return
    opened.current = flow.id
    openQuietly(page)
  }, [flow, page])
  // As after a pasted key: the row behind the sheet shows the account.
  useEffect(() => { if (flow?.phase === 'connected') close() }, [flow?.phase])
  useEffect(() => () => leaveConnecting(), [])
  const start = async () => {
    setStarted(true); setProblem(null)
    try { await startConnecting(service) } catch (error) { setProblem(failure(`connect ${name}`, error)) }
  }
  const failed = problem ?? (flow?.phase === 'failed' ? { error: { data: { problem: flow.problem } }, action: `connect ${name}` } : null)
  // Somebody cancelled it in another window: back to the first step.
  const busy = started && !failed && flow?.phase !== 'canceled'
  const idle = !busy && !failed
  return <SheetStep
    testId="sandbox-connect" title={title} description={failed ? undefined : page ? 'Approve Kybern on the page that shows this code.' : idle || !flow || flow.phase === 'starting' ? about : undefined}
    other={page ? { label: 'Open page again', testId: 'sandbox-connect-reopen', onClick: () => openQuietly(page) } : busy ? undefined : { label: 'Paste API key', testId: 'sandbox-connect-key', onClick: onKey }}
    primary={busy ? undefined : failed ? { label: 'Try again', testId: 'sandbox-connect-again', focus: true, onClick: () => void start() } : { label: IN_BROWSER, testId: 'sandbox-connect-start', page: true, focus: true, onClick: () => void start() }}
  >
    {idle ? undefined : <>
      {page && flow?.code && <Code code={flow.code} />}
      {busy && <WaitingLine testId="sandbox-connect-waiting" status={page ? 'Waiting for your approval…' : flow?.phase === 'checking' ? 'Checking the account…' : 'Opening the page…'} />}
      {failed && <SheetProblem problem={failed} testId="sandbox-connect-problem" />}
    </>}
  </SheetStep>
}

/** Large enough to compare at a glance with the page beside it. */
function Code({ code }: { code: string }) {
  const t = useTheme()
  const c = useControls()
  return <div testId="sandbox-connect-code" aria-label={`Code ${code}`} style={{ display: 'flex', justifyContent: 'center', paddingTop: 14, paddingBottom: 14, borderRadius: RADIUS.field, backgroundColor: c.secondary.bg }}>
    <Label color={t.text} size={22} lineHeight={28} weight={500} style={{ fontFamily: FONT_MONO }}>{code}</Label>
  </div>
}
