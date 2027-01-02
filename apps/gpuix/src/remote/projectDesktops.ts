// The desktops a thread can show, wherever it runs itself: of the sandboxes its project has on any machine, and of one that its
// own agents work in. A desktop is asked for by a thread in its sandbox, over the machine that keeps it.
import { useMemo } from 'react'
import { sandboxPrice } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { listedName } from '../../../../packages/kybern-client/src/sandboxList.ts'
import type { ProjectId, SandboxListState, SandboxStage, Thread, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import type { AheadPlace } from '../sandboxes/ahead.ts'
import { threadIn } from '../sandboxes/list.ts'
import { useSandboxesAt, type ListedSandbox } from '../sandboxes/listed.ts'
import type { SandboxHome } from '../sandboxes/store.ts'
import { machineOfThreadId, useApp } from '../state.ts'
import { REMOTE_SCREENS } from './flag.ts'
import { desktopId, getRemote } from './store.ts'

/** A screen, and how it is asked for. */
export interface DesktopTarget {
  /** What its screen is kept by (`RemoteState.desktops`). */
  id: string
  box: string
  /** A thread in the sandbox. */
  threadId: ThreadId
  /** The machine that keeps it; unset for the one that has the thread. */
  home?: SandboxHome
  name: string
  stage: SandboxStage
  price?: string
}
export interface ProjectDesktop extends DesktopTarget { service: string; state: SandboxListState; /** The thread or its agents work there. */ own: boolean }

const STAGES: Readonly<Record<SandboxListState, SandboxStage>> = { waiting: 'working', working: 'working', on: 'idle', starting: 'starting', asleep: 'asleep', failed: 'failed', deleting: 'saving' }

/** The thread's own first, the others as they are listed. */
export function desktopsOf(thread: Pick<Thread, 'id'>, listed: readonly ListedSandbox[], places: readonly AheadPlace[], screen = (item: ListedSandbox) => item.screen): ProjectDesktop[] {
  const found = listed.flatMap((item): ProjectDesktop[] => {
    const use = item.used_by.find((one) => one.thread_id === thread.id || one.agents?.includes(thread.id))
    const shown = screen(item), threadId = threadIn(use ? { used_by: [use] } : item)
    if (!shown || !threadId || item.prepared) return []
    if (!use && !places.some((place) => place.home === item.machineId && place.projectId === item.project_id)) return []
    return [{ id: shown === 'own' ? threadId : item.box_id, box: item.box_id, threadId, home: item.machineId, name: listedName(item), service: item.service, state: item.state, stage: STAGES[item.state] ?? 'idle', price: sandboxPrice(item) ?? undefined, own: !!use }]
  })
  return [...found.filter((one) => one.own), ...found.filter((one) => !one.own)]
}

const hasScreen = (item: ListedSandbox) => (REMOTE_SCREENS ? (getRemote().desktops[item.box_id] ? 'shared' : undefined) : item.screen)

/** `ready`: every machine that could have one has answered. */
export function useDesktops(thread: Pick<Thread, 'id' | 'project_id'> | null): { desktops: readonly ProjectDesktop[]; ready: boolean } {
  // They change whenever a machine's projects do.
  const projects = useApp((s) => s.projects)
  const id = thread?.id, project = thread?.project_id
  const { places, homes } = useMemo(() => {
    if (!id || !project) return { places: [], homes: [] }
    const places = placesOf(project, machineHub().view().projects, machineHub().localMachineId)
    return { places, homes: [...places.map((place) => place.home), machineOfThreadId(id)] }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, id, project])
  const all = useSandboxesAt(homes)
  return useMemo(() => {
    const keys = [...new Set(homes.map((home) => home ?? ''))]
    return { desktops: id ? desktopsOf({ id }, keys.flatMap((key) => all[key] ?? []), places, hasScreen) : [], ready: keys.every((key) => !!all[key]) }
  }, [all, homes, places, id])
}

/** The project on every machine that has it, under each machine's own id of it. */
export function placesOf(projectId: ProjectId, projects: readonly { instances: readonly { machineId: string; project: { id: ProjectId } }[] }[], local: string | null | undefined): AheadPlace[] {
  const instances = projects.find((one) => one.instances.some((instance) => instance.project.id === projectId))?.instances
  return instances?.map((instance) => ({ home: instance.machineId === local ? undefined : instance.machineId, projectId: instance.project.id })) ?? [{ home: undefined, projectId }]
}

/** The thread's own sandbox. */
export function ownDesktop(thread: Pick<Thread, 'id' | 'sandbox'>): DesktopTarget | null {
  const id = desktopId(thread)
  const box = thread.sandbox?.box_id
  return id && box ? { id, box, threadId: thread.id, name: thread.sandbox!.name || 'the sandbox', stage: thread.sandbox!.stage } : null
}
