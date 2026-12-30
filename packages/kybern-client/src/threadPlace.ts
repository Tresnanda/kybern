// Where a thread runs: the one answer every client draws, in the sidebar, the agents list, the title bar, a tab or a sentence.
// A sandbox wins. Such a thread is kept by a home machine that talks to the sandbox, but the agent works at the service, and
// the person never needs to know the home machine: it shows the service's mark and name, never the machine's badge or
// "on <machine>". Only when the home machine is offline does it matter, and the message that explains that names it.
import { sandboxServiceName } from "./sandboxes.ts";
import type { ThreadSandbox } from "./types.ts";

export type ThreadPlace =
  /** At a sandbox service. `service` is null for a delegated agent that asked for a sandbox before its thread is known. */
  | { kind: "sandbox"; service: string | null }
  /** On another machine of the network. */
  | { kind: "machine"; machineId: string }
  | { kind: "here" };

export interface ThreadPlaceFacts {
  sandbox?: Pick<ThreadSandbox, "service"> | null;
  /** The machine that keeps the thread: unset, or this machine's id, for the machine the person is at. */
  machineId?: string | null;
  /** A delegated agent's workspace, for one whose thread isn't known yet. */
  workspace?: string | null;
}

const HERE: ThreadPlace = { kind: "here" };

export function threadPlace(facts: ThreadPlaceFacts | null | undefined, localMachineId?: string | null): ThreadPlace {
  if (facts?.sandbox) return { kind: "sandbox", service: facts.sandbox.service };
  if (facts?.workspace === "sandbox") return { kind: "sandbox", service: null };
  const machine = facts?.machineId;
  return machine && machine !== localMachineId ? { kind: "machine", machineId: machine } : HERE;
}

/** The machine to draw a badge for, or none: a sandbox thread and a thread here have none. */
export const placeMachine = (place: ThreadPlace): string | undefined => (place.kind === "machine" ? place.machineId : undefined);

/** The service to draw a mark for, or none. */
export const placeService = (place: ThreadPlace): string | undefined => (place.kind === "sandbox" ? place.service ?? undefined : undefined);

/** The place in a few words after other facts ("instabox", "on Studio PC"); none for here. */
export function placeWords(place: ThreadPlace, machineName: (id: string) => string): string | null {
  if (place.kind === "sandbox") return place.service ? sandboxServiceName(place.service) : "Sandbox";
  if (place.kind === "machine") return `on ${machineName(place.machineId)}`;
  return null;
}

/** The place for a tooltip and a screen reader: "Runs in a sandbox at instabox", "Runs on Studio PC"; none for here. */
export function placeSentence(place: ThreadPlace, machineName: (id: string) => string): string | null {
  if (place.kind === "sandbox") return place.service ? `Runs in a sandbox at ${sandboxServiceName(place.service)}` : "Runs in a sandbox";
  if (place.kind === "machine") return `Runs on ${machineName(place.machineId)}`;
  return null;
}
