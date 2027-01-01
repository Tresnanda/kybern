// The merged lists as `state.ts` shows them (design §5.2 step 2).
//
// The app's lists stay `Project[]` / `Thread[]`: the machine the user is at keeps
// its own objects untouched, so one machine looks and costs what it always did.
// Other machines add to them:
//
// - A project that exists on several machines is one row: the local checkout when
//   the user has one, else the first machine's. Projects only another machine has
//   use their replicated placement, falling back to the default space.
// - A thread of another machine is listed under that row: its `project_id` becomes
//   the row's project, `ownProjectId` keeps its own, and `machineId` names its owner.
//   Everything that looks a project up by `thread.project_id` keeps working.
//
// Remapped objects are memoized per source object, so a refresh that changed one
// machine leaves every other row the same object.
import { logicalSpace, prepareSpacePlacements } from '../../../../packages/kybern-client/src/spacePlacements.ts'
import { isChildThread, isInboundThread, isRemoteChildThread } from '../../../../packages/kybern-client/src/subagents.ts'
import { scopedKey, type LogicalProject, type MachineThread, type MergedThread } from '../../../../packages/kybern-client/src/machineMerge.ts'
import type { MergedView } from '../../../../packages/kybern-client/src/machines.ts'
import { FREE_CHAT_PROJECT_ID, isFreeChatProject, type MachineId, type Project, type Thread } from '../../../../packages/kybern-client/src/types.ts'

/** A thread as the app lists it. The machine the user is at has none of the extra fields. */
export type StateThread = Thread & {
  /** The owning machine; unset for the machine the user is at. */
  machineId?: MachineId
  /** The thread's own project on its machine, when `project_id` was moved to the merged row. */
  ownProjectId?: string
  /** The owning machine is not reachable: this is its last cached copy. */
  offline?: boolean
  lastSeenAt?: number
}

export interface MergedLists {
  projects: Project[]
  /** Threads of other machines, ready to be listed with the local ones. */
  threads: StateThread[]
  /**
   * Delegated children other machines run for a thread, ready for `nav.children`: `parent_thread_id` names the thread that
   * delegated them (their `origin`), so the transcript's launch card and the sidebar find them like a local child. With them,
   * the subagents and delegated children of other machines' threads on those machines (`MergeInput.children`).
   */
  children: StateThread[]
  /** Machines that have a checkout of a listed project, by the listed project's id. */
  machinesOf: Map<string, MachineId[]>
  /** Copies of a listed project whose folder is gone on their machine, by the listed project's id. */
  goneOf: Map<string, GoneCopy[]>
}

/** A machine's copy of a group project whose repositories are all missing on disk: its folder is gone. */
export interface GoneCopy {
  machineId: MachineId
  /** That machine's own project id. */
  projectId: string
}

/** Whether a project's folder is gone: a group whose every repository is missing. */
export const folderGone = (project: Project) =>
  project.kind === 'group' && (project.members?.length ?? 0) > 0 && project.members!.every((member) => member.status !== 'ok')

export interface MergeInput {
  view: MergedView
  localProjects: readonly Project[]
  /** The space remote-only projects are listed in (the default space), or null. */
  spaceOfForeign: () => string | null
  /** Children of other machines' threads on their own machine (`nav/remoteChildren.ts` `RemoteChildStore`). */
  children?: ReadonlyMap<MachineId, readonly Thread[]>
}

export class ListMerger {
  private readonly foreignProjects = new WeakMap<Project, { space: string | null; project: Project }>()
  private readonly remapped = new WeakMap<Thread, { projectId: string; offline: boolean; lastSeenAt?: number; result: StateThread }>()

  merge(input: MergeInput): MergedLists {
    const { view, localProjects } = input
    prepareSpacePlacements(view.projects)
    const local = view.machines.find((machine) => machine.isLocal)?.machineId
    const defaultSpace = input.spaceOfForeign()
    const localIds = new Set(localProjects.map((project) => project.id))
    const machinesOf = new Map<string, MachineId[]>()
    const goneOf = new Map<string, GoneCopy[]>()
    const noteGone = (listed: string, instances: LogicalProject['instances']) => {
      const gone = instances.filter((instance) => folderGone(instance.project)).map((instance) => ({ machineId: instance.machineId, projectId: instance.project.id }))
      if (gone.length) goneOf.set(listed, gone)
    }
    const shown = new Map<string, string>()   // logical key -> listed project id
    const projects: Project[] = [...localProjects]
    const remoteOnly: Project[] = []
    for (const logical of view.projects) {
      const here = local ? logical.instances.find((instance) => instance.machineId === local && localIds.has(instance.project.id)) : undefined
      if (here) {
        shown.set(logical.key, here.project.id)
        machinesOf.set(here.project.id, logical.instances.map((instance) => instance.machineId))
        noteGone(here.project.id, logical.instances)
        continue
      }
      // Free chat is every machine's; a remote one is listed with the local "Chats".
      if (logical.instances.every((instance) => isFreeChatProject(instance.project.id))) { shown.set(logical.key, FREE_CHAT_PROJECT_ID); continue }
      const primary = logical.primary.project
      const space = logicalSpace(logical, defaultSpace)
      let entry = this.foreignProjects.get(primary)
      if (!entry || entry.space !== space) {
        entry = { space, project: space === null ? primary : { ...primary, space_id: space } }
        this.foreignProjects.set(primary, entry)
      }
      remoteOnly.push(entry.project)
      shown.set(logical.key, primary.id)
      machinesOf.set(primary.id, logical.instances.map((instance) => instance.machineId))
      noteGone(primary.id, logical.instances)
    }
    projects.push(...remoteOnly)
    const threads: StateThread[] = []
    const children: StateThread[] = []
    for (const merged of view.threads.all) {
      if (merged.machineId === local) continue
      const thread = merged.thread as MachineThread
      // The hidden threads that record another machine's tool calls are never listed, even from a cached copy of an older list.
      if (isInboundThread(thread) || thread.status === 'archived') continue
      if (isRemoteChildThread(thread)) children.push(this.remap(merged, shown.get(merged.projectKey) ?? thread.project_id))
      else if (!isChildThread(thread)) threads.push(this.remap(merged, shown.get(merged.projectKey) ?? thread.project_id))
    }
    if (input.children?.size) {
      // Listed under the project row their own project is shown in, like the machine's other threads.
      const projectOf = new Map<string, string>()
      for (const logical of view.projects) for (const instance of logical.instances) projectOf.set(scopedKey(instance.machineId, instance.project.id), logical.key)
      for (const [machineId, list] of input.children) {
        const machine = view.machines.find((summary) => summary.machineId === machineId)
        if (!machine || machine.isLocal) continue
        for (const thread of list) {
          if (thread.status === 'archived' || isInboundThread(thread)) continue
          const projectKey = projectOf.get(scopedKey(machineId, thread.project_id)) ?? `local:${machineId}:${thread.project_id}`
          const merged: MergedThread = { key: scopedKey(machineId, thread.id), machineId, thread, projectKey, offline: machine.offline, ...(machine.offline && machine.lastSeenAt !== undefined ? { lastSeenAt: machine.lastSeenAt } : {}) }
          children.push(this.remap(merged, shown.get(projectKey) ?? thread.project_id))
        }
      }
    }
    return { projects, threads, children, machinesOf, goneOf }
  }

  private remap(merged: MergedThread, projectId: string): StateThread {
    const thread = merged.thread as Thread
    const offline = merged.offline
    const own = projectId === thread.project_id ? undefined : thread.project_id
    const old = this.remapped.get(thread)
    if (old && old.projectId === projectId && old.offline === offline && old.lastSeenAt === merged.lastSeenAt) return old.result
    const result: StateThread = {
      ...thread,
      project_id: projectId,
      ...(isRemoteChildThread(thread) ? { parent_thread_id: thread.origin!.thread_id! } : {}),
      machineId: merged.machineId,
      ...(own ? { ownProjectId: own } : {}),
      ...(offline ? { offline: true } : {}),
      ...(merged.lastSeenAt !== undefined ? { lastSeenAt: merged.lastSeenAt } : {}),
    }
    this.remapped.set(thread, { projectId, offline, ...(merged.lastSeenAt !== undefined ? { lastSeenAt: merged.lastSeenAt } : {}), result })
    return result
  }
}

type MovingThread = Pick<StateThread, 'id' | 'moved' | 'machineId'>
/** The listed thread that carries on one that moved to another machine. */
export function continuationOf<T extends MovingThread>(thread: Pick<StateThread, 'moved'>, threads: readonly T[], local: MachineId | undefined): T | null {
  const moved = thread.moved
  if (moved?.state !== 'departed' || !moved.peer_thread_id) return null
  return threads.find((item) => item.id === moved.peer_thread_id && (item.machineId ?? local) === moved.peer) ?? null
}

const shownThreads = new WeakMap<readonly MovingThread[], { peers: string; shown: readonly MovingThread[] }>()
/** The threads a list shows: one that moved is listed once, where it is now. Its old copy stays away while that machine is in
 *  the network, also once the thread was archived there; without the machine the copy is all there is. */
export function withoutMovedCopies<T extends MovingThread>(threads: T[], hasMachine: (machineId: MachineId) => boolean): T[] {
  const departed = threads.filter((thread) => thread.moved?.state === 'departed')
  if (!departed.length) return threads
  const peers = departed.map((thread) => (hasMachine(thread.moved!.peer) ? '1' : '0')).join('')
  const old = shownThreads.get(threads)
  if (old?.peers === peers) return old.shown as T[]
  const shown = threads.filter((thread) => thread.moved?.state !== 'departed' || !hasMachine(thread.moved.peer))
  shownThreads.set(threads, { peers, shown })
  return shown
}

/** Pinned first, then newest: the order the sidebar lists threads in. */
export const byPinnedThenNewest = (a: Thread, b: Thread) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at)

/** A daemon's answer about a listed thread, as the app lists it. The answer doesn't say which machine it came from: listed as it is,
 *  another machine's thread would count as a local one, and the next merge would list it twice. */
export const asListed = (listed: StateThread, answer: Thread): StateThread =>
  listed.machineId
    ? { ...answer, project_id: listed.project_id, machineId: listed.machineId, ...(listed.ownProjectId ? { ownProjectId: listed.ownProjectId } : {}) }
    : answer

/** A thread's project on the machine that owns it. */
export const ownProjectOf = (thread: Pick<StateThread, 'project_id' | 'ownProjectId'>) => thread.ownProjectId ?? thread.project_id
