// What a sandbox runs: its usual system, or another one at a service that has several (`SandboxServiceInfo.systems`). Standard
// goes without saying, so nothing names it except the choice itself.
import type { SandboxServiceInfo, SandboxSignIn, SandboxSizeInfo, SandboxSystem, SandboxSystemInfo } from "./types.ts";

const NAMES: Readonly<Record<SandboxSystem, string>> = { standard: "Standard", omarchy: "Omarchy", t3os: "t3os", android: "Android", iphone: "iPhone" };

const isKnown = (system: string): system is SandboxSystem => Object.hasOwn(NAMES, system);

export const sandboxSystemName = (system: SandboxSystem): string => (isKnown(system) ? NAMES[system] : system);

/** The system's name where it has to be said; `null` for the standard one. */
export const unusualSystem = (system: SandboxSystem | null | undefined): string | null => (!system || system === "standard" ? null : sandboxSystemName(system));

/** Absent is the standard one. */
export const sameSystem = (a: SandboxSystem | null | undefined, b: SandboxSystem | null | undefined): boolean => (a ?? "standard") === (b ?? "standard");

/** A thread can work in it. An iPhone runs on a Mac that is there for its phones alone, and is made from the Phone panel. */
export const holdsThreads = (system: SandboxSystem | null | undefined): boolean => system !== "iphone";

/** What a person can choose at a service, in its order; none where there is nothing to choose. One a newer daemon names is left out. */
export function systemsToChoose(service: Pick<SandboxServiceInfo, "systems"> | undefined): readonly SandboxSystemInfo[] {
  const known = (service?.systems ?? []).filter((info) => isKnown(info.system) && holdsThreads(info.system));
  return known.length > 1 ? known : [];
}

/** Without the sizes that the system doesn't run on. */
export const sizesFor = <T extends Pick<SandboxSizeInfo, "cpus" | "memory_mb">>(info: SandboxSystemInfo | undefined, sizes: readonly T[]): readonly T[] =>
  info?.min_cpus || info?.min_memory_mb ? sizes.filter((size) => size.cpus >= (info.min_cpus ?? 0) && size.memory_mb >= (info.min_memory_mb ?? 0)) : sizes;

/** The sign-ins as they count in a sandbox of `service` with this system: on some, the service's own don't. */
export const signInsWith = (info: SandboxSystemInfo | undefined, service: string | undefined, signIns: readonly SandboxSignIn[]): readonly SandboxSignIn[] =>
  info?.without_service_sign_ins ? signIns.map((entry) => (entry.services ? { ...entry, services: entry.services.filter((there) => there.service !== service) } : entry)) : signIns;
