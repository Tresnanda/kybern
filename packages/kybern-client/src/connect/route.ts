// Connect as a route of a machine: its address, and what the machine set needs from whatever opens the channels.
// Types and pure helpers only, so the desktop, whose daemon does the encryption, loads none of the channel's code.
import type { MachineId } from "../types.ts";
import type { ConnectErrorCode } from "./errors.ts";

const ADDRESS = /^connect:\/\/([A-Za-z0-9._:-]{1,80})((?:\/[^?#]*)?)((?:\?[^#]*)?)$/;

/** The address of a machine reached through a channel this client opens itself. */
export const connectUrl = (machineId: MachineId): string => `connect://${machineId}`;
/** Whether an address goes through a channel of this client. The desktop's Connect route is an `http` address. */
export const isConnectUrl = (url: string): boolean => url.startsWith("connect://");

/** The machine at the other end of the channel, and the path and query on it. */
export function parseConnectUrl(url: string): { machineId: MachineId; path: string } | undefined {
  const match = ADDRESS.exec(url);
  return match ? { machineId: match[1]!, path: match[2]! + match[3]! } : undefined;
}

/** Another machine on the account, as the directory lists it. */
export interface ConnectMachine {
  id: MachineId;
  name: string;
  os: string;
  signingKey: string;
  online: boolean;
}

export type ConnectOpened =
  /** The channel is open and the machine proved the signing key `signingKey`. */
  | { kind: "open"; signingKey: string; latencyMs?: number }
  /** Not now. `waiting` is a machine that is not connected to the service; `onChange` says when it is. */
  | { kind: "closed"; code: ConnectErrorCode; until?: number };

export type ConnectSession =
  | { kind: "token"; token: string }
  /** A person has to allow this device on the machine; `code` is what both screens show. `onChange` follows. */
  | { kind: "waiting"; code: string }
  | { kind: "failed"; code: ConnectErrorCode };

export interface ConnectChange {
  /** Every machine when left out. */
  machineId?: MachineId;
  /**
   * `open`: the channel opened. `waiting`: the machine left, and the channel with it. `decided`: someone answered this
   * device's request. `account`: signed in or out, or the directory changed. `limit`: a daily limit began or ended.
   */
  kind: "open" | "waiting" | "decided" | "account" | "limit";
}

/** What `MachineSet` uses of Connect (`ConnectClient` in `connect.ts` is one). */
export interface ConnectRoutes {
  /** The machines of the account besides this device's own. `undefined` until the saved account was read. */
  machines(): readonly ConnectMachine[] | undefined;
  /**
   * Open the channel to a machine, or say why it isn't. Calling it again while the machine is waiting or the client
   * backs off sends nothing. `signingKey` is the key this device pinned; another one is refused.
   */
  open(machineId: MachineId, signingKey?: string): Promise<ConnectOpened>;
  /** A device token from the machine itself, over its open channel. */
  session(machineId: MachineId): Promise<ConnectSession>;
  /** `url` is a `connect://` address with a path. */
  socket(url: string, token: string, headers?: Record<string, string>): WebSocket;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Nothing uses the machine's channel any more: close it once its last stream ends. */
  release(machineId: MachineId): void;
  /** A dropped socket is no change: the room dials again, and `socket` waits for it. */
  onChange(listener: (change: ConnectChange) => void): () => void;
}
