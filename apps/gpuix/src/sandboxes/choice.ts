// Whether the next new chat runs in a sandbox, and in which: the part of the draft the Run on picker, the tray and the send
// share. A choice belongs to its project and stays for the next chat; joining a sandbox that is there counts once.
import { useMemo } from 'react'
import { isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import type { Project, ProjectId, ProviderKind } from '../../../../packages/kybern-client/src/types.ts'
import { getData, patchDraft, useComposer } from '../composer/store.ts'
import { getFocusedPaneId, useApp } from '../state.ts'
import { agentBlocker, canStart, defaultSandbox, joinableSandboxes, sandboxOffers, settledTarget, type ExistingSandbox, type LastSandbox, type SandboxOffer, type SandboxTarget } from './model.ts'
import { openSandboxSetup, showSandboxSheet, useSandboxesOn, useSandboxSource, type SandboxHome } from './store.ts'

export interface SandboxChoice {
  /** This chat can run in a sandbox: the feature is on, and the project is one repository of the computer the person is at. */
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

export function useSandboxChoice(projectId: ProjectId | null | undefined, project: Project | undefined, eligible: boolean, home?: SandboxHome): SandboxChoice {
  const here = useSandboxesOn()
  const { services, signIns, sizes, loaded } = useSandboxSource(home)
  // Another machine's daemon answers with its services once it can start sandboxes.
  const on = home ? loaded : here
  const picked = useComposer((d) => (projectId ? d.draft.sandboxes?.[projectId] : undefined))
  const next = useComposer((d) => !!d.draft.sandboxNext)
  const lastService = useComposer((d) => d.draft.sandboxLast?.service)
  const lastSizes = useComposer((d) => d.draft.sandboxSizes)
  const threads = useApp((s) => s.threads)
  const offered = on && eligible && !!projectId && !!project?.is_git && !isGroupProject(project)
  return useMemo(() => {
    if (!offered) return NO_SANDBOX
    const offers = sandboxOffers(services, sizes)
    const existing = joinableSandboxes(threads, projectId).filter((box) => offers.some((offer) => offer.service === box.service))
    const last = { service: lastService, sizes: lastSizes ?? {} }
    const wanted = next || !!picked
    return { offered, needsSetup: !canStart(services, signIns), offers, existing, last, wanted, target: !wanted ? null : picked ? settledTarget(picked, offers, existing, last) : defaultSandbox(offers, last), ...(home ? { home } : {}) }
  }, [offered, services, signIns, sizes, picked, next, lastService, lastSizes, threads, projectId, home])
}

/** Run the project's next chats in `target`, or on a computer again (`null`). */
export function chooseSandbox(projectId: ProjectId, target: SandboxTarget | null, paneId = getFocusedPaneId()) {
  const draft = getData(paneId).draft
  const { [projectId]: _was, ...others } = draft.sandboxes ?? {}
  patchDraft({
    sandboxNext: false,
    sandboxes: target ? { ...others, [projectId]: target } : others,
    ...(target ? { sandboxLast: { service: target.service } } : {}),
    ...(target?.size ? { sandboxSizes: { ...draft.sandboxSizes, [target.service]: target.size } } : {}),
  }, paneId)
}

/** The page's "New thread": the new chat opens with a sandbox chosen, whichever project it is for. */
export const startInSandbox = () => patchDraft({ sandboxNext: true })

/** The chat went to `target`. The next one gets a new sandbox again, not a place in the same one. */
export function keepNewSandbox(projectId: ProjectId, target: SandboxTarget, paneId: string) {
  chooseSandbox(projectId, { service: target.service, ...(target.size ? { size: target.size } : {}) }, paneId)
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
