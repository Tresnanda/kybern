// Whether Home can work. The computer the phone is at (its own connection) answering is the usual case. With several
// machines the phone also reaches the others itself, so one computer that stopped answering does not turn Home into
// the "Open connections" screen while the rest of the network is up: threads, spaces and new chats go through them,
// and a new chat for the computer that is away waits in a member's outbox.
import type { ConnectionStatus } from "../../../../packages/kybern-client/src/client";
import { machineReachable } from "../../../../packages/kybern-client/src/machineTarget";
import type { MachineSummary } from "../../../../packages/kybern-client/src/machines";
import type { ReachPhase } from "./reconnectGrace";

export interface HomeReach {
  /** The computer the phone is at answers. */
  connected: boolean;
  /** Home works: that computer answers, or another machine of the network does, or it dropped a moment ago. */
  reachable: boolean;
  /** Set while it is on its way back after the grace: Home says "Reconnecting…" quietly instead of "offline". */
  reconnecting?: true;
}

/**
 * `phase` is how the computer's connection reads (`reconnectGrace.ts`). Right after a drop or a return to the app
 * (`settling`) Home stays as it was; while it is `reconnecting` Home says so instead of calling it offline.
 */
export function homeReach(
  status: ConnectionStatus,
  machines: readonly Pick<MachineSummary, "status" | "isLocal">[],
  phase?: ReachPhase,
): HomeReach {
  const connected = status === "open";
  const network = machines.length > 1 && machines.some((machine) => !machine.isLocal && machineReachable(machine.status));
  const reachable = connected || network || (phase === "settling" && status !== "idle");
  return !reachable && phase === "reconnecting" ? { connected, reachable, reconnecting: true } : { connected, reachable };
}
