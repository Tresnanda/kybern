// Why something over Connect did not work, in the contract's own codes. The words people read come from
// `problems.ts` and the machine set; `message` here is for logs and Show details.
import type { Problem, ProblemKind } from "../types.ts";

export type ConnectErrorCode =
  // The service's (docs/design/connect.md, "Service API").
  | "bad_request" | "unauthorized" | "not_found" | "expired" | "used" | "id_taken" | "too_many_machines" | "too_many_devices"
  | "sign_up_off" | "relay_off" | "person_limit" | "service_limit" | "rate_limited" | "unavailable" | "too_many_waiting"
  // This side's.
  /** The service did not answer, or not in a way that makes sense. */
  | "offline"
  /** The machine is not connected to the service. `ready` follows when it is. */
  | "waiting"
  /** The app is in the background: nothing is dialed. */
  | "suspended"
  /** This device, or the machine, was removed from the account. A signed call then answers `unauthorized`. */
  | "removed"
  | "signed_out"
  /** The machine's key is not the one this device knows, or its certificate does not hold. */
  | "key_changed"
  /** The machine does not know this device yet. */
  | "unknown_peer"
  | "version"
  | "refused"
  | "file_too_big"
  | "channel_closed"
  | "cancelled";

const KINDS: Partial<Record<ConnectErrorCode, ProblemKind>> = {
  file_too_big: "file_too_big",
  person_limit: "connect_person_limit",
  service_limit: "connect_service_limit",
  relay_off: "connect_relay_off",
  too_many_machines: "connect_too_many_machines",
  expired: "sign_in_expired",
  removed: "connect_removed",
  unauthorized: "connect_removed",
  key_changed: "machine_key_changed",
  offline: "connect_offline",
  unavailable: "connect_offline",
};

/** What `describeProblem` words, for the codes with a problem of their own. `until` is when a daily limit ends (ms). */
export function connectProblem(code: ConnectErrorCode, until?: number, detail: string = code): Problem | undefined {
  const kind = KINDS[code];
  if (!kind) return undefined;
  const at = until === undefined ? {} : { action: { id: "retry", label: "Try again", params: { at: new Date(until).toISOString() } } };
  return { kind, subject: "connect", detail: `connect: ${detail}`, retryable: kind !== "file_too_big" && kind !== "machine_key_changed", ...at };
}

export class ConnectError extends Error {
  readonly code: ConnectErrorCode;
  /** Carries the problem as a daemon's refusal does, so the same words are shown for both. */
  readonly data?: { problem: Problem };
  /** When trying again makes sense, for a daily limit (ms). */
  readonly until?: number;
  constructor(code: ConnectErrorCode, message: string = code, until?: number) {
    super(message);
    this.name = "ConnectError";
    this.code = code;
    if (until !== undefined) this.until = until;
    const problem = connectProblem(code, until, message);
    if (problem) this.data = { problem };
  }
}

/** A file over what Kybern Connect carries (25 MB). */
export const fileTooBig = () => new ConnectError("file_too_big", "Files over 25 MB cannot go through Kybern Connect");

export const connectCode = (error: unknown): ConnectErrorCode => (error instanceof ConnectError ? error.code : "offline");
