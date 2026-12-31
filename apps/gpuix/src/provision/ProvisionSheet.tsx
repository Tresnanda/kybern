// "Add to another machine…" (ADE-86 provisioning): pick a machine that lacks the project, where it goes there and which env
// files come along, then follow it to "Added to os-kdi". Every call goes to the SOURCE machine (the one that sends it, any
// member that has the project); the folder chooser browses the TARGET. The work is an outbox item, so closing the sheet or
// an offline target does not stop it.
import { problemSentence } from '../problems/sentence.ts'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { PROVISION_CHANGED_NOTIFICATION, type ProvisionStatus } from '../../../../packages/kybern-client/src/types.ts'
import {
  PROVISION_COPY as COPY, defaultEnvFiles, defaultPath, expandPath, displayPath, pathAccepted, provisionFraction, partialGroupDetail, targetDetail, provisionAddLabel, provisionSettled, provisionStatusText,
} from '../../../../packages/kybern-client/src/provision.ts'
import { Dialog } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { useControls } from '../kit/controls.ts'
import { MachineChoice, MachineChoices } from '../machines/MachineChoices.tsx'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { glyphOfMachine } from '../machines/index.ts'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { Label, useTheme } from '../ui.tsx'
import { EnvFileList, FolderField, ProgressBar, targetClient, useProvisionPlan } from './parts.tsx'
import { useMachineLive } from '../machines/away.ts'
import { provisionContextOf } from './targets.ts'

/** `inline` draws the sheet in the window instead of a popup layer (native fixtures, whose captures leave popups out). */
export function ProvisionSheet({ projectId, machineId, close, inline = false }: { projectId: string; machineId?: string; close: () => void; inline?: boolean }) {
  const t = useTheme()
  const c = useControls()
  const Frame = inline
    ? ({ children, testId }: { children: ReactNode; testId?: string; onClose: () => void; width: number; busy?: boolean }) => <div testId={testId} style={{ display: 'flex', flexDirection: 'column', width: 560, alignSelf: 'center', borderRadius: 16, borderWidth: 1, borderColor: c.ink(0.1), backgroundColor: t.v('--popover') }}>{children}</div>
    : Dialog
  const [sourceId, setSourceId] = useState<string | null>(null)
  const context = useMemo(() => provisionContextOf(projectId, machineId, sourceId), [projectId, machineId, sourceId])
  const source = context?.instances.find((instance) => instance.machineId === context.source) ?? null
  const choosable = context?.targets.filter((target) => !target.has) ?? []
  const [targetId, setTargetId] = useState<string | null>(null)
  const target = choosable.find((item) => item.machineId === targetId) ?? choosable[0] ?? null
  // Read in render: `null` while the source machine is away (no throw into the sheet), its client again once it is back.
  const sourceLive = useMachineLive(source?.machineId)
  const sourceClient = useMemo(() => targetClient(source?.machineId), [source?.machineId, sourceLive])
  const [path, setPath] = useState<string | null>(null)
  const [env, setEnv] = useState<string[] | null>(null)
  const { plan, check, checking, error: planError } = useProvisionPlan(sourceClient, source?.projectId ?? projectId, target?.machineId ?? null, path)
  // A new target proposes its own folder and keeps the env selection to its defaults.
  useEffect(() => { setPath(null) }, [target?.machineId, source?.machineId])
  useEffect(() => { if (plan && path === null) setPath(defaultPath(plan)) }, [plan, path])
  useEffect(() => { if (plan && env === null) setEnv(defaultEnvFiles(plan.env_files)) }, [plan, env])
  const [status, setStatus] = useState<ProvisionStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!status || !sourceClient || provisionSettled(status)) return
    const stop = sourceClient.onNotification(PROVISION_CHANGED_NOTIFICATION, (params) => {
      const next = params as ProvisionStatus
      if (next.operation_id === status.operation_id) setStatus(next)
    })
    return stop
  }, [status?.operation_id, sourceClient, status && provisionSettled(status)])
  const project = plan?.project_name ?? context?.name ?? 'this project'
  const ready = !!plan && !plan.blocked && !!target && !checking && (path ?? '').trim() !== '' && pathAccepted(check)
  const add = async () => {
    if (!ready || !sourceClient || !target || !source) return
    setBusy(true); setError('')
    try {
      const started = await sourceClient.call('projects.provision', { project_id: source.projectId, machine: target.machineId, path: expandPath(path!, plan?.target_home, plan?.target.os), env_files: env ?? [] })
      setStatus(started)
    } catch (e) { setError(problemSentence(e, { action: 'set up this machine' })) } finally { setBusy(false) }
  }
  const dismiss = () => { if (!busy) close() }
  const running = !!status && !provisionSettled(status)
  const title = COPY.sheetTitle(project)

  if (status) {
    const done = status.phase === 'done'
    const failed = status.phase === 'failed' || status.phase === 'cancelled'
    const where = status.result?.project.path ?? status.path ?? ''
    return <Frame onClose={dismiss} width={560} testId="provision-sheet">
      <DialogHeader title={done ? `Added to ${status.target_name}` : failed ? `Unable to add ${project}` : COPY.adding(status.target_name)} description={done ? `${project} is in the sidebar on ${status.target_name} now.` : failed ? 'Nothing else changed on either machine.' : 'You can close this; it keeps going and waits if the machine goes offline.'} onClose={dismiss} />
      <DialogBody footer>
        <div testId="provision-status" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <TargetSummary machineId={status.target} name={status.target_name} line={where ? displayPath(where, plan?.target_home, plan?.target.os) : ''} />
          {!done && <ProgressBar fraction={provisionFraction(status)} failed={failed} />}
          {failed ? <ErrorText testId="provision-error">{provisionStatusText(status)}</ErrorText> : <Label color={t.textSecondary} size={13} lineHeight={20}>{provisionStatusText(status)}</Label>}
        </div>
      </DialogBody>
      <DialogFooter>
        {failed && <Button size="lg" variant="secondary" testId="provision-retry" onClick={() => setStatus(null)}>Change and try again</Button>}
        <Button size="lg" variant={running ? 'secondary' : 'primary'} testId="provision-done" onClick={close}>{running ? 'Close' : COPY.done}</Button>
      </DialogFooter>
    </Frame>
  }

  return <Frame onClose={dismiss} busy={busy} width={560} testId="provision-sheet">
    <DialogHeader title={title} description={COPY.sheetDescription(target?.machineName ?? 'The machine', source?.machineName ?? 'this machine')} onClose={dismiss} />
    <DialogBody footer scroll>
      {!context || !source ? <Hint>{context ? `No machine that has ${project} is online to send it.` : 'This project is not on any machine of your network.'}</Hint> : <>
        {context.instances.length > 1 && <Field label={COPY.from}><div role="radiogroup" aria-label={COPY.from} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {context.instances.map((instance) => <PickerChip key={instance.machineId} testId={`provision-from-${instance.machineId}`} chevron={false} selected={instance.machineId === source.machineId} disabled={!instance.online || busy} secondary={instance.online ? undefined : 'Offline'} label={`From ${instance.machineName}`} onClick={() => setSourceId(instance.machineId)}>{instance.machineName}</PickerChip>)}
        </div></Field>}
        <Field label={COPY.machine}><MachineChoices label={COPY.machine}>
          {context.targets.map((item) => <MachineChoice key={item.machineId} testId={`provision-machine-${item.machineId}`} machineId={item.machineId} name={item.machineName} online={item.online} selectable={!item.has} checked={target?.machineId === item.machineId} disabled={busy}
            detail={item.has || !item.online ? targetDetail(item, project) : undefined} onSelect={() => setTargetId(item.machineId)} />)}
        </MachineChoices></Field>
        {choosable.length === 0 && <Hint>{`Every machine in your network already has ${project}.`}</Hint>}
        {planError && <ErrorText testId="provision-plan-error">{planError}</ErrorText>}
        {plan?.blocked && <ErrorText testId="provision-blocked">{plan.blocked}</ErrorText>}
        {target && !plan && !planError && <Hint>{`Asking ${target.machineName} where it keeps projects…`}</Hint>}
        {plan && !plan.blocked && <>
          {partialGroupDetail(plan) && <Hint>{partialGroupDetail(plan)}</Hint>}
          <Field label={COPY.folder}><FolderField plan={plan} path={path ?? ''} onPath={setPath} check={check} checking={checking} disabled={busy} /></Field>
          <Field label={COPY.envFiles}><EnvFileList plan={plan} selected={env ?? []} onChange={setEnv} disabled={busy} /></Field>
        </>}
        {error && <ErrorText testId="provision-start-error">{error}</ErrorText>}
      </>}
    </DialogBody>
    <DialogFooter>
      <Button size="lg" variant="secondary" disabled={busy} onClick={dismiss}>Cancel</Button>
      <Button size="lg" variant="primary" testId="provision-confirm" busy={busy} disabled={!ready} onClick={() => void add()}>{plan ? provisionAddLabel(plan) : target ? COPY.add(target.machineName) : 'Add'}</Button>
    </DialogFooter>
  </Frame>
}

function TargetSummary({ machineId, name, line }: { machineId: string; name: string; line: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
    <MachineBadge glyph={glyphOfMachine(machineId)} size={20} />
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={20} weight={500} truncate>{name}</Label>
      {line && <Label color={t.textSecondary} size={12} lineHeight={16} truncate>{line}</Label>}
    </div>
  </div>
}
