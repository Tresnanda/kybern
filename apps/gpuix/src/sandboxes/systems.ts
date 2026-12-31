// What a new sandbox starts with. Standard is the service's usual one and goes without saying: it is only named where another one
// could be chosen. A service with one system has no list here.
import type { SandboxSizeInfo } from '../../../../packages/kybern-client/src/types.ts'
import { REMOTE_SCREENS } from '../remote/flag.ts'

export type SandboxSystem = 'standard' | 'omarchy' | 't3os' | 'android'
export const SYSTEM_NAMES: Readonly<Record<SandboxSystem, string>> = { standard: 'Standard', omarchy: 'Omarchy', t3os: 't3os', android: 'Android' }

const SYSTEMS: Readonly<Record<string, readonly SandboxSystem[]>> = { instabox: ['standard', 'omarchy', 't3os', 'android'] }

/** The systems of a service, Standard first; none when there is nothing to choose. */
export const systemsAt = (service: string): readonly SandboxSystem[] => (REMOTE_SCREENS && Object.hasOwn(SYSTEMS, service) ? SYSTEMS[service]! : [])
/** Those a chat can start in. Android is a phone for testing apps, not a place to work. */
export const chatSystemsAt = (service: string): readonly SandboxSystem[] => systemsAt(service).filter((system) => system !== 'android')

export const serviceWith = (system: SandboxSystem): string | undefined => Object.keys(SYSTEMS).find((service) => SYSTEMS[service]!.includes(system))

/** Android needs 4 CPUs and 8 GB, so smaller sizes aren't offered with it. */
export const sizesFor = (system: SandboxSystem, sizes: readonly SandboxSizeInfo[]): readonly SandboxSizeInfo[] =>
  system === 'android' ? sizes.filter((size) => size.cpus >= 4 && size.memory_mb >= 8192) : sizes

/** The system `by` steps from `from`, or undefined past an end. */
export const stepSystem = (systems: readonly SandboxSystem[], from: SandboxSystem, by: 1 | -1): SandboxSystem | undefined => systems[systems.indexOf(from) + by]
