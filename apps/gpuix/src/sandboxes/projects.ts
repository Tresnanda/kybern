// The projects a sandbox can be made for, each with the machine that makes it: the computer the person is at when it has the
// project, else one in reach that does. The Run on picker goes by the same rule (`useDraftTarget`).
import { isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import { isFreeChatProject, SANDBOX_AHEAD_FEATURE, type ProjectId } from '../../../../packages/kybern-client/src/types.ts'
import { infoOf, primaryId } from '../accounts/store.ts'
import { liveMachines } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { getState } from '../state.ts'
import { fitsSandbox } from './choice.ts'
import type { SandboxHome } from './store.ts'

export interface SandboxProject {
  /** As the app lists it. */
  id: ProjectId
  name: string
  /** Several repositories under one folder. */
  group: boolean
  /** The machine that makes the sandbox; unset for this computer. */
  home: SandboxHome
  /** The project's id there. */
  ownId: ProjectId
}

export function sandboxProjects(): SandboxProject[] {
  const hub = machineHub()
  const live = new Set(liveMachines(hub).split(' '))
  const known = hub.machineCount > 1 ? hub.view().projects : []
  return getState().projects.flatMap((project) => {
    if (isFreeChatProject(project.id)) return []
    const instances = known.find((one) => one.instances.some((instance) => instance.project.id === project.id))?.instances ?? []
    const here = !instances.length || instances.some((instance) => instance.machineId === hub.localMachineId)
    const at = here
      ? { home: undefined, project: instances.find((instance) => instance.machineId === hub.localMachineId)?.project ?? project }
      : instances.filter((instance) => live.has(instance.machineId)).map((instance) => ({ home: instance.machineId, project: instance.project }))[0]
    const features = at && infoOf(at.home ?? primaryId())?.features
    if (!at || !features?.includes(SANDBOX_AHEAD_FEATURE) || !fitsSandbox(at.project, features)) return []
    return [{ id: project.id, name: project.name, group: isGroupProject(project), home: at.home, ownId: at.project.id }]
  })
}

/** The one the person is most likely to mean: that of the last thread in a sandbox, else of the last thread. */
export function likelyProject(projects: readonly SandboxProject[]): SandboxProject | undefined {
  const recent = getState().threads.filter((thread) => projects.some((project) => project.id === thread.project_id))
  const id = (recent.find((thread) => thread.sandbox) ?? recent[0])?.project_id
  return projects.find((project) => project.id === id) ?? projects[0]
}
