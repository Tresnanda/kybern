// The service's API (docs/design/connect.md, "Service API"). What it answers is checked before it is used: the service
// is trusted to forward bytes and to name the account's machines, never to say who a machine is.
import type { Clock } from "../machines.ts";
import { fromBase64, fromUtf8, keyFromBase64, nulJoined, concat, toBase64, toBase64Url, toHex, utf8 } from "./bytes.ts";
import type { ConnectCrypto } from "./crypto.ts";
import { ConnectError, type ConnectErrorCode } from "./errors.ts";
import { isConnectId } from "./link.ts";
import type { KeyPair } from "./noise.ts";

export const RELAY_PROTOCOL = "kybern.connect.v1";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ANSWER = 1024 * 1024;

/** This device on the account: its id and both key pairs. The secrets live in the platform's secure store. */
export interface ConnectIdentity {
  id: string;
  name: string;
  os: string;
  /** Ed25519: signs calls to the service. */
  signing: KeyPair;
  /** X25519: the channel's static key. */
  connect: KeyPair;
}

export interface ConnectAccount {
  /** GitHub's numeric id. */
  id: string;
  login: string;
}
export interface DirectoryMachine {
  id: string;
  name: string;
  os: string;
  signing_key: string;
  connect_key: string;
  cert: string;
  added_at: string;
  last_active_at: string;
  online: boolean;
}
export type DirectoryDevice = Omit<DirectoryMachine, "cert" | "online">;
export interface Directory {
  revision: number;
  account: ConnectAccount;
  machines: DirectoryMachine[];
  devices: DirectoryDevice[];
}
export interface Joined {
  account: ConnectAccount;
  directory: Directory;
}
export interface Login {
  login_id: string;
  secret: string;
  url: string;
  code: string;
  expires_at: string;
}

/** Opens a WebSocket. `headers` reach the server only where the platform can send them. */
export type ConnectSocketFactory = (url: string, protocols: string[], headers?: Record<string, string>) => WebSocket;

export interface ServiceOptions {
  crypto: ConnectCrypto;
  clock: Clock;
  fetch: typeof fetch;
  socket: ConnectSocketFactory;
}

const CODES: ReadonlySet<string> = new Set<ConnectErrorCode>([
  "bad_request", "unauthorized", "not_found", "expired", "used", "id_taken", "too_many_machines", "too_many_devices",
  "sign_up_off", "relay_off", "person_limit", "service_limit", "rate_limited", "unavailable",
]);

/** 00:00 UTC after `now`: when the daily allowances start again. */
export const nextUtcDay = (now: number): number => (Math.floor(now / 86_400_000) + 1) * 86_400_000;

export function serviceError(code: unknown, now: number): ConnectError {
  const known = typeof code === "string" && CODES.has(code) ? (code as ConnectErrorCode) : "offline";
  const daily = known === "person_limit" || known === "service_limit" || known === "relay_off";
  return new ConnectError(known, known, daily ? nextUtcDay(now) : undefined);
}

// ---- answers ----

const isText = (value: unknown, max = 300): value is string => typeof value === "string" && value.length <= max;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function isMember(value: unknown): value is DirectoryDevice {
  return isObject(value) && isConnectId(value.id) && isText(value.name) && isText(value.os) && !!keyFromBase64(value.signing_key) && !!keyFromBase64(value.connect_key);
}
export function parseDirectory(value: unknown): Directory | undefined {
  if (!isObject(value) || typeof value.revision !== "number" || !isAccount(value.account)) return undefined;
  if (!Array.isArray(value.machines) || !Array.isArray(value.devices)) return undefined;
  const machines = value.machines.filter((m): m is DirectoryMachine => isMember(m) && typeof (m as DirectoryMachine).cert === "string");
  return { revision: value.revision, account: value.account, machines, devices: value.devices.filter(isMember) };
}
const isAccount = (value: unknown): value is ConnectAccount => isObject(value) && typeof value.id === "string" && /^\d{1,20}$/.test(value.id) && isText(value.login, 100);
function parseJoined(value: unknown): Joined | undefined {
  if (!isObject(value) || !isAccount(value.account)) return undefined;
  const directory = parseDirectory(value.directory);
  return directory && directory.account.id === value.account.id ? { account: value.account, directory } : undefined;
}

// ---- certificates and proofs ----

/** Whether `machine`'s Connect key was signed by its own signing key: the service cannot make one. */
export function certificateHolds(crypto: ConnectCrypto, machine: Pick<DirectoryMachine, "id" | "signing_key" | "connect_key" | "cert">): boolean {
  const signing = keyFromBase64(machine.signing_key);
  const connect = keyFromBase64(machine.connect_key);
  const cert = base64Signature(machine.cert);
  if (!signing || !connect || !cert) return false;
  try {
    return crypto.verify(cert, nulJoined("kybern-connect-key-v1", machine.id, connect), signing);
  } catch {
    return false;
  }
}
function base64Signature(text: string): Uint8Array | undefined {
  const raw = fromBase64(text);
  return raw?.length === 64 ? raw : undefined;
}

export function joinOf(crypto: ConnectCrypto, me: ConnectIdentity) {
  return {
    kind: "device" as const,
    id: me.id,
    name: me.name,
    os: me.os,
    signing_key: toBase64(me.signing.publicKey),
    connect_key: toBase64(me.connect.publicKey),
    proof: toBase64(crypto.sign(nulJoined("kybern-connect-join-v1", "device", me.id, me.connect.publicKey), me.signing.secret)),
  };
}

export class ConnectService {
  /** The service's address, as `serviceBase` writes it. */
  readonly base: string;
  private readonly options: ServiceOptions;

  constructor(base: string, options: ServiceOptions) {
    this.base = base;
    this.options = options;
  }

  async meta(): Promise<{ version: number; relay: boolean; sign_up: boolean }> {
    return (await this.request("GET", "/v1/meta")) as { version: number; relay: boolean; sign_up: boolean };
  }

  async startLogin(me: ConnectIdentity): Promise<Login> {
    const login = (await this.request("POST", "/v1/logins", joinOf(this.options.crypto, me))) as Login;
    if (!isObject(login) || !isText(login.login_id) || !/^[A-Za-z0-9._~-]{1,512}$/.test(String(login.secret)) || !isText(login.url, 2000) || !isText(login.code) || !isText(login.expires_at)) throw new ConnectError("offline", "The service sent an unexpected answer");
    // The page is opened in the person's browser: it has to be the service's own.
    if (!login.url.startsWith(`${new URL(this.base).origin}/`)) throw new ConnectError("offline", "The service named a page that is not its own");
    return login;
  }

  /** The socket that says when the sign-in is done. */
  loginSocket(login: Login): WebSocket {
    return this.options.socket(`${this.base.replace(/^http/, "ws")}/v1/logins/${encodeURIComponent(login.login_id)}/wait`, [RELAY_PROTOCOL, `secret.${login.secret}`], {
      Authorization: `Bearer ${login.secret}`,
    });
  }
  /** What a login socket sent: the account, or the error it failed with. Anything else is ignored. */
  loginResult(text: unknown): Joined | ConnectError | undefined {
    let message: unknown;
    try {
      message = JSON.parse(String(text));
    } catch {
      return undefined;
    }
    if (!isObject(message)) return undefined;
    if (message.t === "failed") return serviceError(message.code, this.options.clock.now());
    if (message.t !== "done") return undefined;
    return parseJoined(message) ?? new ConnectError("offline", "The service sent an unexpected answer");
  }
  async cancelLogin(login: Login): Promise<void> {
    await this.request("DELETE", `/v1/logins/${encodeURIComponent(login.login_id)}`, undefined, { Authorization: `Bearer ${login.secret}` });
  }

  async redeem(invite: string, me: ConnectIdentity): Promise<Joined> {
    const joined = parseJoined(await this.request("POST", "/v1/invites/redeem", { invite, join: joinOf(this.options.crypto, me) }));
    if (!joined) throw new ConnectError("offline", "The service sent an unexpected answer");
    return joined;
  }

  async directory(me: ConnectIdentity, account: string): Promise<Directory> {
    const directory = parseDirectory(await this.signed(me, account, "GET", "/v1/directory"));
    if (!directory || directory.account.id !== account) throw new ConnectError("offline", "The service sent an unexpected answer");
    return directory;
  }

  async ticket(me: ConnectIdentity, account: string, host: string): Promise<{ url: string; ticket: string }> {
    const answer = (await this.signed(me, account, "POST", "/v1/tickets", { host })) as { url: string; ticket: string };
    const secure = this.base.startsWith("https:") ? /^wss:\/\//i : /^wss?:\/\//i;
    if (!isObject(answer) || !isText(answer.url, 2000) || !secure.test(answer.url) || !/^[A-Za-z0-9._~-]{1,4096}$/.test(String(answer.ticket)))
      throw new ConnectError("offline", "The service sent an unexpected answer");
    return answer;
  }
  relaySocket(ticket: { url: string; ticket: string }): WebSocket {
    return this.options.socket(ticket.url, [RELAY_PROTOCOL, `ticket.${ticket.ticket}`]);
  }

  async rename(me: ConnectIdentity, account: string, name: string): Promise<void> {
    await this.signed(me, account, "PATCH", "/v1/self", { name });
  }
  async remove(me: ConnectIdentity, account: string, kind: "machine" | "device", id: string): Promise<void> {
    await this.signed(me, account, "DELETE", `/v1/${kind}s/${id}`);
  }
  async deleteAccount(me: ConnectIdentity, account: string): Promise<void> {
    await this.signed(me, account, "DELETE", "/v1/account");
  }

  /** `Authorization` for a signed call to `path` (with its query) now. */
  authorization(me: ConnectIdentity, account: string, method: string, path: string, body: Uint8Array): string {
    const { crypto, clock } = this.options;
    const seconds = Math.floor(clock.now() / 1000);
    const message = concat(utf8("kybern-connect-api-v1\0"), utf8(`${method}\n${path}\n${seconds}\n${toHex(crypto.sha256(body))}`));
    return `Kybern1 ${account}.${me.id}.${seconds}.${toBase64Url(crypto.sign(message, me.signing.secret))}`;
  }

  private signed(me: ConnectIdentity, account: string, method: string, path: string, data?: unknown): Promise<unknown> {
    const body = data === undefined ? new Uint8Array(0) : utf8(JSON.stringify(data));
    // The signature covers the path the service sees, and its address may have one of its own.
    const full = `${new URL(this.base).pathname.replace(/\/$/, "")}${path}`;
    return this.request(method, path, data, { Authorization: this.authorization(me, account, method, full, body) });
  }

  private async request(method: string, path: string, data?: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    const { clock } = this.options;
    const controller = new AbortController();
    const timer = clock.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.options.fetch(`${this.base}${path}`, {
        method,
        headers: { accept: "application/json", ...(data === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        signal: controller.signal,
        redirect: "error",
      });
      const raw = new Uint8Array(await response.arrayBuffer());
      if (raw.length > MAX_ANSWER) throw new ConnectError("offline", "The service sent an unexpected answer");
      const answer: unknown = raw.length ? JSON.parse(fromUtf8(raw)) : undefined;
      if (!response.ok) throw serviceError(isObject(answer) && isObject(answer.error) ? answer.error.code : undefined, clock.now());
      return answer;
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      throw new ConnectError("offline", error instanceof Error ? error.message : undefined);
    } finally {
      clock.clearTimeout(timer);
    }
  }
}
