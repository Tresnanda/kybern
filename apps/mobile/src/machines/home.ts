// Which machine the phone is "at" (design §5.3: one `MachineSet`, no single active computer). The computer the phone
// was paired through is home while it answers. When it stops answering past the reconnect grace and another machine
// of the network is live, that machine is home instead: the screens' connection status, unrouted requests, settings,
// usage, notes, tasks and new chats follow it. Home goes back to the paired computer as soon as it answers again.
//
// Pure (tested in `tests/home-machine.test.mjs`); `hub.ts` feeds it on every status and grace change.
import type { MachineId } from "../../../../packages/kybern-client/src/types";
import type { ReachPhase } from "../state/reconnectGrace";

export interface HomeCandidate {
  machineId: MachineId;
  /** Its connection answers now. */
  live: boolean;
  /** Where it is on its way back (`reconnectGrace.ts`). */
  phase: ReachPhase;
  /** It speaks the network protocol and can queue sends for away machines (`outbox.enqueue`). */
  member: boolean;
  latencyMs?: number;
}

export interface HomeInput {
  /** The paired computer (the phone's own connection). */
  primaryId: MachineId | undefined;
  /** How the paired computer's connection reads now. */
  primaryPhase: ReachPhase;
  /** Home before this change, for stickiness. */
  current: MachineId | undefined;
  /** Every other machine the phone knows. */
  candidates: readonly HomeCandidate[];
}

/**
 * - The paired computer while it answers. A drop shorter than the grace (`settling`) keeps it home, so a blip or a
 *   return from the background never moves anything.
 * - Past the grace, a live machine of the network: the one that is home already while it stays up (a member's own
 *   short drop is held by its grace too), else the nearest member, else any live machine.
 * - Nothing else answers: the paired computer, which then reads as offline.
 */
export function chooseHome({ primaryId, primaryPhase, current, candidates }: HomeInput): MachineId | undefined {
  if (!primaryId) return undefined;
  if (primaryPhase === "live") return primaryId;
  const away = current !== undefined && current !== primaryId;
  // Not failed over yet: a short drop keeps the paired computer home.
  if (!away && primaryPhase === "settling") return primaryId;
  const others = candidates.filter((c) => c.machineId !== primaryId);
  const kept = away ? others.find((c) => c.machineId === current) : undefined;
  if (kept && (kept.live || kept.phase === "settling")) return kept.machineId;
  const best = others
    .filter((c) => c.live)
    .sort((a, b) => Number(b.member) - Number(a.member) || (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity))[0];
  return best?.machineId ?? primaryId;
}
