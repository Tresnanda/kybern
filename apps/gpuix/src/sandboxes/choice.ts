// Whether the next new chat runs in a sandbox, and in which: the part of the draft the Run on picker, the tray and the send
// share. A choice belongs to its project and stays for the next chat; joining a sandbox that is there counts once.
import { useMemo } from 'react'
import { isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import type { MachineChoice } from '../../../../packages/kybern-client/src/machineTarget.ts'
import { unusualSystem } from '../../../../packages/kybern-client/src/sandboxSystems.ts'
import { SANDBOX_GROUPS_FEATURE, type Project, type ProjectId, type ProviderKind, type SandboxRequest, type SandboxSignInFrom, type ThreadSandbox } from '../../../../packages/kybern-client/src/types.ts'
import { infoOf, primaryId } from '../accounts/store.ts'
import { getData, patchDraft, useComposer } from '../composer/store.ts'
import { getFocusedPaneId, useApp } from '../state.ts'
import { useAhead } from './ahead.ts'
import { useListed } from './listed.ts'
import { agentBlocker, canStart, defaultSandbox, forChats, joinableSandboxes, sandboxOffers, settledTarget, withAhead, withListed, type ExistingSandbox, type LastSandbox, type SandboxOffer, type SandboxTarget } from './model.ts'
import { openSandboxSetup, sandboxHomeOf, showSandboxSheet, useSandboxesOn, useSandboxSource, type SandboxHome } from './store.ts'

export interface SandboxChoice {
  /** This chat can run in a sandbox: the feature is on, and the project has a repository. A group needs a daemon that can take one. */
  offered: boolean
  /** A service or an agent's sign-in is missing: sending opens the setup first. */
  needsSetup: boolean
  /** The connected services. */
  offers: readonly SandboxOffer[]
  existing: readonly ExistingSandbox[]
  last: LastSandbox
  /** The person wants a sandbox. The chat never goes to a computer while this is true, even when `target` can't be had. */
  wanted: boolean
  target: SandboxTarget | null
  /** The machine the sandbox starts from, whose services, sign-ins and sizes these are; unset for this computer. */
  home?: SandboxHome
}

export const NO_SANDBOX: SandboxChoice = Object.freeze({ offered: false, needsSetup: false, offers: [], existing: [], last: { sizes: {} }, wanted: false, target: null })

const NO_MACHINES: readonly MachineChoice[] = []

/** The project can go into a sandbox at a daemon with these `features`. A group's own folder is often no repository; its members are. */
export const fitsSandbox = (project: Pick<Project, 'is_git' | 'kind'> | undefined, features: readonly string[] | undefined): boolean =>
  isGroupProject(project) ? !!features?.includes(SANDBOX_GROUPS_FEATURE) : !!project?.is_git

/** `home`: where a new sandbox starts from. `machines`: the ones that have the project, whose sandboxes can be joined. */
export function useSandboxChoice(projectId: ProjectId | null | undefined, project: Project | undefined, eligible: boolean, home?: SandboxHome, machines: readonly MachineChoice[] = NO_MACHINES): SandboxChoice {
  const here = useSandboxesOn()
  const { services, signIns, sizes, loaded } = useSandboxSource(home)
  // Another machine's daemon answers with its services once it can start sandboxes.
  const on = home ? loaded : here
  const picked = useComposer((d) => (projectId ? d.draft.sandboxes?.[projectId] : undefined))
  const next = useComposer((d) => !!d.draft.sandboxNext)
  const lastService = useComposer((d) => d.draft.sandboxLast?.service)
  const lastSizes = useComposer((d) => d.draft.sandboxSizes)
  const lastSystem = useComposer((d) => (projectId ? d.draft.sandboxSystems?.[projectId] : undefined))
  const threads = useApp((s) => s.threads)
  const offered = on && eligible && !!projectId && fitsSandbox(project, infoOf(home ?? primaryId())?.features)
  // Where the project is, under each machine's own id of it.
  const places = useMemo(() => {
    if (!offered) return []
    if (!machines.length) return [{ home, projectId }]
    return machines.flatMap((machine) => (machine.selectable && machine.state === 'online' && machine.project ? [{ home: machine.isLocal ? undefined : machine.machineId, projectId: machine.project.id }] : []))
  }, [offered, machines, home, projectId])
  const made = useAhead(places)
  const listed = useListed(places)
  return useMemo(() => {
    if (!offered) return NO_SANDBOX
    const offers = sandboxOffers(services, sizes)
    // A thread in a sandbox that is there starts on the machine that keeps it, so that one has to be in reach.
    const reach = threads.filter((thread) => { const at = sandboxHomeOf(thread); return !at || machines.some((machine) => machine.machineId === at && machine.selectable && machine.state === 'online') })
    const existing = forChats(withListed(withAhead(joinableSandboxes(reach, projectId, sandboxHomeOf), made, threads), listed, offers, threads), offers)
    const last = { service: lastService, sizes: lastSizes ?? {}, system: lastSystem }
    const wanted = next || !!picked
    return { offered, needsSetup: !canStart(services, signIns), offers, existing, last, wanted, target: !wanted ? null : picked ? settledTarget(picked, offers, existing, last) : defaultSandbox(offers, last, existing), ...(home ? { home } : {}) }
  }, [offered, services, signIns, sizes, picked, next, lastService, lastSizes, lastSystem, threads, projectId, home, machines, made, listed])
}

/** Run the project's next chats in `target`, or on a computer again (`null`). The system is remembered by itself: it stays when
 *  the project's chats go somewhere else for a while. */
export function chooseSandbox(projectId: ProjectId, target: SandboxTarget | null, paneId = getFocusedPaneId()) {
  const draft = getData(paneId).draft
  const { [projectId]: _was, ...others } = draft.sandboxes ?? {}
  const { system, ...place } = target ?? {}
  patchDraft({
    sandboxNext: false,
    sandboxes: target ? { ...others, [projectId]: { ...place, service: target.service } } : others,
    ...(target ? { sandboxLast: { service: target.service } } : {}),
    ...(target?.size ? { sandboxSizes: { ...draft.sandboxSizes, [target.service]: target.size } } : {}),
    ...(system && !target?.boxId ? { sandboxSystems: { ...draft.sandboxSystems, [projectId]: system } } : {}),
  }, paneId)
}

/** After the setup: the new chat has a sandbox chosen, whichever project it is for. */
export const startInSandbox = () => patchDraft({ sandboxNext: true })

/** What `threads.create` is asked for. */
export const sandboxRequest = ({ service, boxId, size, system, fresh }: SandboxTarget, signIn?: SandboxSignInFrom): SandboxRequest => ({
  service, ...(boxId ? { box_id: boxId } : { ...(size ? { size } : {}), ...(unusualSystem(system) ? { system } : {}), ...(fresh ? { new: true } : {}) }), ...(signIn ? { sign_in: signIn } : {}),
})
/** The new thread's sandbox until the daemon tells of it. */
export const startingSandbox = (target: SandboxTarget, existing: readonly ExistingSandbox[], signIn?: SandboxSignInFrom): ThreadSandbox => ({
  ...sandboxRequest(target, signIn), ...(target.boxId ? { name: existing.find((box) => box.boxId === target.boxId)?.name ?? null } : {}), ...(target.system ? { system: target.system } : {}),
  state: 'starting', stage: 'starting', since: new Date().toISOString(),
})

/** The chat went to `target`. The next one gets a new sandbox again, not a place in the same one. */
export function keepNewSandbox(projectId: ProjectId, target: SandboxTarget, paneId: string) {
  chooseSandbox(projectId, { service: target.service, ...(target.size ? { size: target.size } : {}), ...(target.fresh ? { fresh: true } : {}) }, paneId)
  patchDraft({ sandboxSignIns: undefined }, paneId)
}

/**
 * Whether the message can go now. If something is missing it opens right here and the message stays in the composer: the two
 * steps when nothing is set up, or the sign-in of the agent that was chosen.
 */
export function readyToSend(choice: SandboxChoice, agent: ProviderKind | undefined, signIns: Parameters<typeof agentBlocker>[1]): boolean {
  if (!choice.wanted) return true
  if (choice.needsSetup || !choice.target) { openSandboxSetup(() => {}); return false }
  if (agent && agentBlocker(agent, signIns, choice.target.service) === 'signed_out') { showSandboxSheet({ kind: 'sign_in', agent, ...(choice.home ? { machineId: choice.home } : {}) }); return false }
  return true
}
