// What the Fork and Continue sheets share about the machine picked: which machines there are, and where the project goes on one
// that doesn't have it yet (that machine proposes the folder; it travels with the fork or move).
import { useEffect, useMemo, useState } from 'react'
import type { ForkInstance } from '../../../../packages/kybern-client/src/forkMachine.ts'
import { defaultPath, displayPath, expandPath, partialGroupDetail, pathAccepted } from '../../../../packages/kybern-client/src/provision.ts'
import type { PathCheck, ProvisionChoice, ProvisionPlan } from '../../../../packages/kybern-client/src/types.ts'
import { ErrorText, Field, Hint } from '../kit/Dialog.tsx'
import { Button } from '../kit/Button.tsx'
import { ownProjectOf, type StateThread } from '../machines/merged.ts'
import { FolderField, useProvisionPlan } from '../provision/parts.tsx'
import { provisionContextOf } from '../provision/targets.ts'
import { threadClient } from '../state.ts'
import { forkTargetsOf } from './targets.ts'

/** A machine of the sheet: one that has the project, or one it will be added to first. */
export type SheetTarget = ForkInstance & { missing?: boolean }

/** Machines without the project are offered too: the daemon adds it there first. */
export function useSheetTargets(thread: StateThread | undefined): SheetTarget[] {
  return useMemo(() => {
    if (!thread) return []
    const having = forkTargetsOf(thread)
    const context = thread.subagent ? null : provisionContextOf(ownProjectOf(thread), thread.machineId)
    const missing = (context?.targets ?? []).filter((item) => !item.has).map((item) => ({ machineId: item.machineId, machineName: item.machineName, projectId: '', online: item.online, missing: true }))
    return [...having.filter((item) => !missing.some((other) => other.machineId === item.machineId)), ...missing]
  }, [thread])
}

export interface TargetFolder {
  plan: ProvisionPlan | null; path: string | null; setPath: (path: string) => void
  check: PathCheck | null; checking: boolean
  /** The machine has the project, or a folder for it that works. */
  ready: boolean
  params: { provision?: ProvisionChoice }
}

export function useTargetFolder(thread: StateThread | undefined, target: SheetTarget | undefined): TargetFolder {
  const [client] = useState(() => { try { return thread ? threadClient(thread.id, thread.machineId) : null } catch { return null } })
  const [path, setPath] = useState<string | null>(null)
  const { plan, check, checking } = useProvisionPlan(client, thread ? ownProjectOf(thread) : '', target?.missing ? target.machineId : null, path)
  useEffect(() => setPath(null), [target?.machineId])
  useEffect(() => { if (plan && path === null) setPath(defaultPath(plan)) }, [plan, path])
  const ready = !target?.missing || (!!plan && !plan.blocked && !checking && pathAccepted(check) && (path !== null || !plan.target.online))
  return { plan, path, setPath, check, checking, ready, params: target?.missing ? { provision: path ? { path: expandPath(path, plan?.target_home, plan?.target.os) } : {} } : {} }
}

/** Under the machines when the picked one lacks the project: what is added there first, and where. */
export function ProvisionLine({ target, folder, busy, then }: { target: SheetTarget; folder: TargetFolder; busy: boolean; /** "the fork starts there" */ then: string }) {
  const [changing, setChanging] = useState(false)
  useEffect(() => setChanging(false), [target.machineId])
  const { plan, path, setPath, check, checking } = folder
  const shown = plan && path ? displayPath(path, plan.target_home, plan.target.os) : null
  const env = plan?.env_files.length ?? 0
  return <div testId="fork-provision" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    {plan?.blocked ? <ErrorText testId="fork-provision-blocked">{plan.blocked}</ErrorText> : changing && plan
      ? <Field label={`Folder on ${target.machineName}`}><FolderField testId="fork-provision-folder" plan={plan} path={path ?? ''} onPath={setPath} check={check} checking={checking} disabled={busy} /></Field>
      : <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <div style={{ display: 'flex', flexShrink: 1, flexGrow: 1, minWidth: 0 }}><Hint>{plan ? `${partialGroupDetail(plan) ? 'The missing repos are added first' : `${target.machineName} gets the project first${shown ? `, in ${shown}` : ''}`}${env ? `, with ${env === 1 ? 'its env file' : `its ${env} env files`}` : ''}; then ${then}.` : `Asking ${target.machineName} where it keeps projects…`}</Hint></div>
        {plan && plan.target.online && <Button size="sm" variant="ghost" testId="fork-provision-change" style={{ flexShrink: 0 }} disabled={busy} onClick={() => setChanging(true)}>Change folder…</Button>}
      </div>}
  </div>
}
