// Why something over Connect did not work, in the contract's own codes. The words people read come from
// `problems.ts` and the machine set; `message` here is for logs and Show details.

export type ConnectErrorCode =
  // The service's (docs/design/connect.md, "Service API").
  | "bad_request" | "unauthorized" | "not_found" | "expired" | "used" | "id_taken" | "too_many_machines" | "too_many_devices"
  | "sign_up_off" | "relay_off" | "person_limit" | "service_limit" | "rate_limited" | "unavailable"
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

export class ConnectError extends Error {
  readonly code: ConnectErrorCode;
  /** When trying again makes sense, for a daily limit (ms). */
  readonly until?: number;
  constructor(code: ConnectErrorCode, message: string = code, until?: number) {
    super(message);
    this.name = "ConnectError";
    this.code = code;
    if (until !== undefined) this.until = until;
  }
}

export const connectCode = (error: unknown): ConnectErrorCode => (error instanceof ConnectError ? error.code : "offline");
