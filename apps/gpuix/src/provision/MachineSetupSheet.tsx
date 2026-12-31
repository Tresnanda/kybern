// Scoped composer setup. Each target keeps its own folder, explicit env consent and operation;
// retrying one machine never resubmits a successful or queued operation on another. Several machines are asked about one at a
// time (Back, Continue); once started, they are one list of what happens on each.
import { problemSentence } from '../problems/sentence.ts'
import { useWindowSize } from '@gpuix/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import { PROVISION_CHANGED_NOTIFICATION, type ProvisionStatus, type ProvisionPlan, type ProjectsProvisionParams } from '../../../../packages/kybern-client/src/types.ts'
import { defaultPath, expandPath, pathAccepted, provisionFraction, provisionSettled, provisionStatusText, type ProvisionTarget } from '../../../../packages/kybern-client/src/provision.ts'
import { Dialog } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { Label, useTheme } from '../ui.tsx'
import { EnvFileList, FolderField, ProgressBar, useProvisionPlan } from './parts.tsx'
import { fixtureClient, provisionContextOf } from './targets.ts'
import { setupAttempts, type SetupAttempt } from './setupAttempts.ts'
import { SetupStatus } from '../machines/SetupVisuals.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine, machineHub } from '../machines/index.ts'

type Prepared = { ready: boolean; start: () => Promise<void> }

export function MachineSetupSheet({ projectId, targetId, close, onReady, onProvisioned, inline = false }: {
  projectId: string; targetId: string; close: () => void; onReady: (plan?: ProvisionPlan) => Promise<void>; onProvisioned?: (plan: ProvisionPlan) => void; inline?: boolean
}) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const [context] = useState(() => provisionContextOf(projectId))
  const [sourceId, setSourceId] = useState(context?.source)
  const source = context?.instances.find((item) => item.machineId === sourceId)
  const client = useMemo(() => {
    try { return source ? fixtureClient() ?? machineHub().clientFor(source.machineId) : null } catch { return null }
  }, [source?.machineId])
  const missing = context?.targets.filter((item) => !item.has) ?? []
  // The sheet opens only for machines without the project, so a setup remembered as done there was undone since.
  useState(() => { for (const instance of context?.instances ?? []) for (const item of missing) setupAttempts.forgetFinished(setupAttempts.key(instance.machineId, instance.projectId, item.machineId)) })
  const chosen = missing.find((item) => item.machineId === targetId)
  const [all, setAll] = useState(() => !!source && missing.some((item) => item.machineId !== targetId && setupAttempts.get(setupAttempts.key(source.machineId, source.projectId, item.machineId))))
  const targets = all ? missing : chosen ? [chosen] : []
  const prepared = useRef(new Map<string, Prepared>())
  const [readiness, setReadiness] = useState<Record<string, boolean>>({})
  const register = useCallback((id: string, next: Prepared | null) => {
    if (next) prepared.current.set(id, next); else prepared.current.delete(id)
    setReadiness((old) => old[id] === !!next?.ready ? old : { ...old, [id]: !!next?.ready })
  }, [])
  const plans = useRef(new Map<string, ProvisionPlan>())
  const completed = useRef(new Set<string>())
  const provisioned = useRef(onProvisioned)
  provisioned.current = onProvisioned
  const [statuses, setStatuses] = useState<Record<string, ProvisionStatus>>({})
  const report = useCallback((next: ProvisionStatus, plan: ProvisionPlan | null) => {
    setStarted(true)
    if (plan) plans.current.set(next.target, plan)
    if (plan && next.phase === 'done' && !completed.current.has(next.operation_id)) {
      completed.current.add(next.operation_id); provisioned.current?.(plan)
    }
    setStatuses((old) => ({ ...old, [next.target]: next }))
  }, [])
  const [started, setStarted] = useState(() => !!source && targets.some((item) => setupAttempts.get(setupAttempts.key(source.machineId, source.projectId, item.machineId))))
  const [adding, setAdding] = useState(false)
  const [step, setStep] = useState(0)
  const submitting = useRef(false)
  const [choosing, setChoosing] = useState(false)
  const busy = adding || choosing
  const [error, setError] = useState('')
  const [selected, setSelected] = useState(false)
  const selecting = useRef(false)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  const add = async () => {
    if (submitting.current || selecting.current || !targets.length) return
    // A folder can stop being usable after its step: go back to it.
    const unready = targets.findIndex((item) => !prepared.current.get(item.machineId)?.ready)
    if (unready >= 0) { setStep(unready); return }
    submitting.current = true; setStarted(true); setAdding(true)
    try { await Promise.all(targets.map((item) => prepared.current.get(item.machineId)!.start())) }
    finally { submitting.current = false; if (mounted.current) setAdding(false) }
  }
  const useTarget = async () => {
    if (selecting.current || submitting.current) return
    selecting.current = true; setChoosing(true); setError('')
    try { await onReady(plans.current.get(targetId)); if (mounted.current) setSelected(true) } catch (e) { if (mounted.current) setError(problemSentence(e, { action: 'select that machine' })) } finally { selecting.current = false; if (mounted.current) setChoosing(false) }
  }
  const name = context?.name ?? 'this project'
  const done = statuses[targetId]?.phase === 'done'
  const dismiss = () => { if (!submitting.current && !selecting.current) close() }
  useEffect(() => { if (done && !adding) void useTarget() }, [done, adding])
  const steps = started ? 1 : targets.length
  const at = Math.min(step, steps - 1)
  const where = all ? `${targets.length} machines` : chosen?.machineName ?? 'this machine'
  const finished = started && targets.length > 0 && targets.every((item) => statuses[item.machineId]?.phase === 'done')
  const title = !chosen ? 'Connect this machine first' : finished ? `Added ${name} to ${where}` : started ? `Adding ${name} to ${where}` : `Add ${name} to ${where}`
  const content = <>
    <DialogHeader title={title} onClose={dismiss} />
    <DialogBody testId="machine-setup-body" footer scroll>
      {!chosen ? <Hint>{`It isn’t in your network, or it is paused. Then ${name} can be added to it.`}</Hint> : !client || !source ? <Hint>No machine with the complete project is online. Connect a machine that has it and reopen this sheet.</Hint> : <>
        {!started && at === 0 && context!.instances.length > 1 && <Field label="From"><div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {context!.instances.map((item) => <PickerChip key={item.machineId} chevron={false} selected={sourceId === item.machineId} disabled={!item.online} label={`From ${item.machineName}`} onClick={() => setSourceId(item.machineId)}>{item.machineName}</PickerChip>)}
        </div></Field>}
        {/* Every machine stays mounted: each keeps its folder and choices while another one's step shows. */}
        {targets.map((item, index) => <SetupTarget key={`${source.machineId}:${item.machineId}`} sourceId={source.machineId} client={client} projectId={source.projectId} target={item} named={targets.length > 1} hidden={!started && index !== at} step={steps > 1 ? `${index + 1} of ${steps}` : undefined} started={started} register={register} report={report} />)}
        {!started && at === 0 && missing.length > 1 && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Checkbox testId="machine-setup-all" aria-label="Add to every machine without it" checked={all} onCheckedChange={setAll} />
          <Label color={t.text} size={13} lineHeight={20}>Add to every machine without it</Label>
        </div>}
      </>}
      {error && <ErrorText>{error}</ErrorText>}
    </DialogBody>
    <DialogFooter>
      {/* Back takes Cancel's place after the first step; the header's X still leaves. */}
      {at > 0
        ? <Button size="lg" variant="secondary" testId="machine-setup-back" onClick={() => setStep(at - 1)}>Back</Button>
        : <Button size="lg" variant="secondary" testId="machine-setup-cancel" disabled={busy} onClick={dismiss}>{started ? 'Close' : 'Cancel'}</Button>}
      {!chosen && <Button size="lg" variant="primary" testId="machine-setup-settings" onClick={() => { close(); void import('../settings/SettingsScreen.tsx').then((m) => m.openSettingsTab('machines')) }}>Open Machines settings</Button>}
      {chosen && !started && at < steps - 1 && <Button size="lg" variant="primary" testId="machine-setup-continue" disabled={!client || !readiness[targets[at]!.machineId]} onClick={() => setStep(at + 1)}>Continue</Button>}
      {chosen && !started && at === steps - 1 && <Button size="lg" variant="primary" testId="machine-setup-add" busy={busy} disabled={!client || !targets.length || !readiness[targets[at]!.machineId]} onClick={() => void add()}>{`Add to ${where}`}</Button>}
      {done && !selected && <Button size="lg" variant="primary" testId="machine-setup-use" busy={busy} onClick={() => void useTarget()}>Use this machine</Button>}
    </DialogFooter>
  </>
  return inline ? <div testId="machine-setup-sheet" style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 560, maxHeight: size.height - 150, minHeight: 0, flexShrink: 1, overflow: 'hidden', alignSelf: 'center', borderRadius: 16, backgroundColor: t.popover }}>{content}</div>
    : <Dialog testId="machine-setup-sheet" width={560} onClose={dismiss}>{content}</Dialog>
}

function SetupTarget({ client, sourceId, projectId, target, named, hidden, step, started, register, report }: {
  client: KybernClient; sourceId: string; projectId: string; target: ProvisionTarget; /** One of several: it needs its name over its fields. */ named: boolean; /** Another machine's step shows. */ hidden: boolean; /** "1 of 3". */ step?: string; started: boolean
  register: (id: string, next: Prepared | null) => void; report: (status: ProvisionStatus, plan: ProvisionPlan | null) => void
}) {
  const t = useTheme()
  const key = setupAttempts.key(sourceId, projectId, target.machineId)
  const [saved] = useState(() => setupAttempts.get(key))
  const attemptRecord = useRef<SetupAttempt | undefined>(saved)
  const [path, setPath] = useState<string | null>(saved?.request.path ?? null)
  // Never inherit another target's selection or preselect a secret for an extra machine.
  const [env, setEnv] = useState<string[]>(saved?.request.env_files ?? [])
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<ProvisionStatus | null>(saved?.status ?? null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(saved?.error ?? '')
  const operation = useRef<string | null>(saved?.request.operation_id ?? null)
  const inFlight = useRef(false)
  const pendingRequest = useRef<ProjectsProvisionParams | null>(saved?.request ?? null)
  const pendingPlan = useRef<ProvisionPlan | null>(saved?.plan ?? null)
  const { plan, check, checking, error: planError } = useProvisionPlan(client, projectId, target.machineId, path, undefined, attempt)
  useEffect(() => { if (plan && path === null) setPath(defaultPath(plan)) }, [plan, path])
  const updateStatus = (next: ProvisionStatus) => {
    const previous = attemptRecord.current?.status
    if (previous && provisionSettled(previous) && previous.operation_id === next.operation_id && !provisionSettled(next)) return
    if (attemptRecord.current) attemptRecord.current.status = next
    setStatus(next)
  }
  // Subscribe before submitting; a fast local transfer can finish before the RPC response arrives.
  useEffect(() => client.onNotification(PROVISION_CHANGED_NOTIFICATION, (params) => {
    const next = params as ProvisionStatus
    if (next.operation_id === operation.current) updateStatus(next)
  }), [client])
  useEffect(() => { if (status) report(status, pendingPlan.current) }, [status, report])
  useEffect(() => {
    if (!status || provisionSettled(status)) return
    let live = true
    const poll = () => void client.call('projects.provision.status', { operation_id: status.operation_id }).then((next) => { if (live && next.operation_id === operation.current) updateStatus(next) }, () => {})
    const timer = setInterval(poll, 3000)
    poll()
    return () => { live = false; clearInterval(timer) }
  }, [client, status?.operation_id, status && provisionSettled(status)])
  const ready = !busy && !status && (!!pendingRequest.current || !!plan && !plan.blocked && !planError && !checking && !!path?.trim() && pathAccepted(check))
  const start = async () => {
    if (inFlight.current || !ready || (!plan && !pendingPlan.current)) return
    inFlight.current = true
    setBusy(true); setError('')
    // A lost response may still have queued the operation: retries reuse its id and exact consent.
    const options = pendingPlan.current ?? plan!
    const request = pendingRequest.current ?? { project_id: projectId, machine: target.machineId, operation_id: crypto.randomUUID(), path: expandPath(path!, options.target_home, options.target.os), env_files: [...env] }
    try {
      const record = attemptRecord.current ?? { request, plan: options, status: null, error: '' }
      setupAttempts.remember(key, record); attemptRecord.current = record
      pendingRequest.current = request; operation.current = request.operation_id!; pendingPlan.current ??= options
      const next = await client.call('projects.provision', request)
      updateStatus(attemptRecord.current?.status ?? next)
    } catch (e) {
      const message = `${problemSentence(e, { action: 'confirm this setup' })} Its folder and env choices are kept.`
      if (attemptRecord.current) attemptRecord.current.error = message
      setError(message)
    } finally { inFlight.current = false; setBusy(false) }
  }
  useEffect(() => { register(target.machineId, { ready, start }) })
  useEffect(() => () => register(target.machineId, null), [target.machineId, register])
  const failed = status?.phase === 'failed' || status?.phase === 'cancelled'
  // The dot beside the name says it was added; what is left to say is the env files. An offline machine has its own line.
  const line = !status ? '' : status.phase === 'done' ? provisionStatusText(status).split(' · ')[1] ?? '' : status.phase === 'queued' && !target.online ? '' : provisionStatusText(status)
  const retry = () => { if (inFlight.current) return; setupAttempts.forget(key); attemptRecord.current = undefined; operation.current = null; pendingRequest.current = null; pendingPlan.current = null; setStatus(null); setError(''); setAttempt((n) => n + 1) }
  if (hidden) return null
  return <div testId={`machine-setup-${target.machineId}`} style={{ display: 'flex', flexDirection: 'column', gap: named && !started ? 16 : 8 }}>
    {(named || status) && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <MachineBadge glyph={glyphOfMachine(target.machineId)} size={20} />
      <Label color={t.text} size={14} lineHeight={20} weight={600} style={{ flexGrow: 1, flexShrink: 1 }}>{target.machineName}</Label>
      {step && !status && <Label color={t.textTertiary} size={13} lineHeight={20}>{step}</Label>}
      {status && <SetupStatus kind={status.phase === 'done' ? 'ready' : failed ? 'error' : 'waiting'} text={status.phase === 'done' ? 'Added' : failed ? 'Needs attention' : status.phase === 'queued' ? 'Queued' : 'Adding'} />}
    </div>}
    {!target.online && (!status || status.phase === 'queued') && <Hint>Offline. It is added when this machine returns.</Hint>}
    {status ? <>
      {!provisionSettled(status) && provisionFraction(status) !== null && <ProgressBar fraction={provisionFraction(status)} />}
      {failed ? <ErrorText>{provisionStatusText(status)}</ErrorText> : line && <Hint>{line}</Hint>}
      {failed && <div style={{ display: 'flex' }}><Button testId={`machine-setup-retry-${target.machineId}`} size="sm" variant="secondary" disabled={busy} onClick={retry}>Change and try again</Button></div>}
    </> : <>
      {planError && <><ErrorText>{planError}</ErrorText><Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>Retry loading options</Button></>}
      {!plan && !planError && <Hint>Checking this machine…</Hint>}
      {plan?.blocked && <ErrorText>{plan.blocked}</ErrorText>}
      {plan && !plan.blocked && <>
        {plan.kind === 'group' && !named && <Hint>{`Repositories: ${plan.repos.map((repo) => repo.path).join(', ')}`}</Hint>}
        <Field label="Folder"><FolderField testId={`machine-setup-folder-${target.machineId}`} plan={plan} path={path ?? ''} onPath={setPath} check={check} checking={checking} disabled={busy || !!pendingRequest.current} /></Field>
        <Field label="Env files"><EnvFileList testId={`machine-setup-env-${target.machineId}`} plan={plan} hint={named ? null : undefined} selected={env} onChange={setEnv} disabled={busy || !!pendingRequest.current} /></Field>
      </>}
      {error && <ErrorText>{error}</ErrorText>}
      {started && <Button testId={`machine-setup-submit-${target.machineId}`} variant="secondary" disabled={!ready} busy={busy} onClick={() => void start()}>{busy ? 'Adding…' : error ? 'Retry this machine' : 'Add to this machine'}</Button>}
    </>}
  </div>
}
