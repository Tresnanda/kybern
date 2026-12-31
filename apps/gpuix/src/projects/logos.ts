// Which project has which logo, as the daemon this app talks to says. It answers for every machine in the network, so one list
// covers projects whose machine is offline or runs a Kybern without logos.
import { useSyncExternalStore } from 'react'
import { logoAsset, logosByProject, type LogoAssets } from '../../../../packages/kybern-client/src/projectLogos.ts'
import { spaceProject } from '../../../../packages/kybern-client/src/spacePlacements.ts'
import { PROJECT_LOGOS_FEATURE, PROJECTS_LOGOS_CHANGED_NOTIFICATION, type FoundLogo, type ProjectLogo, type ProjectLogoSource } from '../../../../packages/kybern-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { preloadLogo } from '../spaces/images.ts'
import { getClient, getState, subscribe } from '../state.ts'

let supported = false
let logos: readonly ProjectLogo[] = []
/** Made on the first question after the logos or the projects changed. */
let byProject: Map<string, LogoAssets> | null = null
const listeners = new Set<() => void>()
const changed = () => { byProject = null; for (const listener of listeners) listener() }

function adopt(next: readonly ProjectLogo[], on = true) {
  if (on === supported && JSON.stringify(next) === JSON.stringify(logos)) return
  supported = on
  logos = next
  for (const logo of next) { preloadLogo(logo.asset_id); if (logo.dark_asset_id) preloadLogo(logo.dark_asset_id) }
  changed()
}

/** Replace the state wholesale (tests and automation). */
export const setProjectLogos = (next: readonly ProjectLogo[]) => adopt(next)

export function projectLogo(projectId: string | null | undefined): LogoAssets | null {
  if (!projectId || !logos.length) return null
  byProject ??= logosByProject(logos, machineHub().view().projects)
  return byProject.get(projectId) ?? null
}

const follow = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** The asset a project's logo is drawn from on this theme; null without a logo. */
export function useProjectLogoAsset(projectId: string | null | undefined, dark: boolean): string | null {
  return useSyncExternalStore(follow, () => { const logo = projectLogo(projectId); return logo && logoAsset(logo, dark) })
}

/** The daemon keeps logos. */
export const useLogosSupported = () => useSyncExternalStore(follow, () => supported)

let version = 0
export async function loadProjectLogos(): Promise<void> {
  const client = getClient(), mine = ++version
  if (!client) return
  if (!client.info?.features?.includes(PROJECT_LOGOS_FEATURE)) return adopt([], false)
  try {
    const result = await client.call('projects.logos', {})
    if (getClient() === client && version === mine) adopt(result.logos)
  } catch { /* The next connection or change asks again; the folders stand in until then. */ }
}

/** Follow changes made here, by another client or on another machine. Called with each fresh connection (`nav/live.ts`). */
export function followProjectLogos(): () => void {
  const client = getClient()
  if (!client) return () => {}
  adopt([], false)
  // A checkout that only just merged into a project gets its logo with the list that shows it.
  let { projects } = getState()
  const stopLists = subscribe(() => {
    if (getState().projects === projects) return
    ;({ projects } = getState())
    if (logos.length) changed()
  })
  const stopChanges = client.onNotification(PROJECTS_LOGOS_CHANGED_NOTIFICATION, () => { if (getClient() === client) void loadProjectLogos() })
  return () => { stopLists(); stopChanges() }
}

/** Where a project is checked out: this machine first, then the ones that can answer. */
function checkoutsOf(projectId: string) {
  const { projects } = machineHub().view()
  const logical = projects.find((project) => project.instances.some((instance) => instance.project.id === projectId))
  const own = logical?.instances.find((instance) => instance.project.id === projectId)
  if (!logical || !own) {
    const project = getState().projects.find((project) => project.id === projectId)
    const machineId = getClient()?.info?.machine_id
    if (!project || !machineId) throw new Error('The project is gone')
    return [{ machineId, project, offline: false }]
  }
  const local = machineHub().localMachineId
  return [...logical.instances].sort((a, b) => Number(a.offline) - Number(b.offline) || Number(b.machineId === local) - Number(a.machineId === local) || Number(b === own) - Number(a === own))
}

/** The logos in the project's files, from the first machine that has any. Throws when no machine could look. */
export async function findProjectLogos(projectId: string): Promise<FoundLogo[]> {
  let looked = false, failure: unknown
  for (const { machineId, project } of checkoutsOf(projectId)) {
    try {
      const { logos } = await machineHub().clientFor(machineId).call('projects.logos.find', { project_id: project.id })
      looked = true
      if (logos.length) return logos
    } catch (error) { failure ??= error }
  }
  if (!looked && failure) throw failure
  return []
}

/** Give a project a logo, or take it away, on every machine. */
export async function setProjectLogo(projectId: string, logo: ProjectLogoSource | null): Promise<void> {
  const client = getClient()
  if (!client) throw new Error('Not connected')
  const [checkout] = checkoutsOf(projectId)
  const result = await client.call('projects.logos.set', { project: spaceProject(checkout!.machineId, checkout!.project), logo })
  version++
  if (getClient() === client) adopt(result.logos)
}
