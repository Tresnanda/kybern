// This device on Kybern Connect: its keys, its account, and a room per machine. The app hands in the platform's parts
// (secure store, sockets, crypto) and gives the object to `MachineSet` as its Connect route; the desktop needs none of
// this, its daemon does the same work.
import type { Clock } from "../machines.ts";
import type { MachineId } from "../types.ts";
import { fromBase64, toBase64 } from "./bytes.ts";
import type { ConnectCrypto } from "./crypto.ts";
import { randomSecret } from "./crypto.ts";
import { ConnectError, connectCode, type ConnectErrorCode } from "./errors.ts";
import { channelFetch } from "./http.ts";
import { keyPair } from "./noise.ts";
import { Room, type RoomContext } from "./room.ts";
import { parseConnectUrl, type ConnectChange, type ConnectMachine, type ConnectOpened, type ConnectRoutes, type ConnectSession } from "./route.ts";
import { isConnectId, serviceBase, type ConnectLink } from "./link.ts";
import { ConnectService, parseDirectory, type ConnectAccount, type ConnectIdentity, type ConnectSocketFactory, type Directory, type Joined, type Login } from "./service.ts";
import { ConnectSocket, asWebSocket } from "./socket.ts";

/** Where this device's part is kept. Both values are text this module writes; the keys belong in the secure store. */
export interface ConnectStorage {
  readKeys(): Promise<string | null | undefined>;
  writeKeys(text: string): Promise<void>;
  /** The account and its last directory. No secrets. */
  readAccount(): Promise<string | null | undefined>;
  writeAccount(text: string | null): Promise<void>;
}

export interface ConnectClientOptions {
  storage: ConnectStorage;
  crypto: ConnectCrypto;
  /** What this device is called on the account, and the id it pairs with machines under. */
  device: { id: () => string; name: string; os: string };
  socket: ConnectSocketFactory;
  fetch?: typeof fetch;
  clock?: Clock;
  /** Gives the app a turn between pieces of encryption. */
  pause?: () => Promise<void>;
  /** 0 to 1, for the spread of retries. */
  random?: () => number;
}

export interface SignIn {
  /** The page to open in the browser, and the code it shows. */
  url: string;
  code: string;
  expiresAt: number;
  /** Resolves when the account is this device's; rejects with a `ConnectError`. */
  done: Promise<void>;
  cancel(): void;
}

interface SavedAccount {
  v: 1;
  service: string;
  directory: Directory;
  /**
   * The signing key each machine is known by: the one in the link that was scanned, else the first it proved. The
   * service can leave a machine out and list it again, so a key stays until a person removes the machine or signs out.
   */
  keys: Record<MachineId, string>;
}

/** A scanned link's secret lets this device in for five minutes. */
const LINK_MS = 5 * 60_000;
const LOGIN_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/** The directory is read again when the app comes back, at most this often. */
const DIRECTORY_EVERY_MS = 10 * 60_000;

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class ConnectClient implements ConnectRoutes {
  private readonly options: ConnectClientOptions;
  private readonly clock: Clock;
  private readonly crypto: ConnectCrypto;
  private me: ConnectIdentity | undefined;
  private saved: SavedAccount | undefined;
  private service: ConnectService | undefined;
  private loaded: Promise<void> | undefined;
  private isLoaded = false;
  private readonly rooms = new Map<MachineId, Room>();
  private readonly sessions = new Map<MachineId, ConnectSession>();
  private readonly links = new Map<MachineId, { secret: string; signingKey: string; until: number }>();
  private readonly listeners = new Set<(change: ConnectChange) => void>();
  private gate: ConnectError | undefined;
  private gateTimer: unknown;
  private suspended = false;
  private directoryAt = 0;
  private refreshing: Promise<void> | undefined;
  private login: { resume(): void; cancel(): void } | undefined;
  private readonly context: RoomContext;

  constructor(options: ConnectClientOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.crypto = options.crypto;
    this.context = {
      crypto: this.crypto,
      clock: this.clock,
      identity: () => this.me,
      machine: (id) => this.saved?.directory.machines.find((machine) => machine.id === id),
      openSocket: async (id) => {
        const { service, account, me } = this.signedIn();
        try {
          return service.relaySocket(await service.ticket(me, account, id));
        } catch (error) {
          // The account changed while this device wasn't looking.
          if (connectCode(error) === "not_found") void this.refresh().catch(() => {});
          throw error;
        }
      },
      invite: (id, signingKey) => {
        const link = this.links.get(id);
        return link && link.signingKey === signingKey && link.until > this.clock.now() ? link.secret : undefined;
      },
      known: (id) => this.keyOf(id),
      proved: (id, signingKey) => this.proved(id, signingKey),
      refusal: () => (this.suspended ? new ConnectError("suspended") : this.gate),
      stopped: (error, room) => this.stopped(error, room),
      changed: (room, kind) => this.changed(room, kind),
      ...(options.pause ? { pause: options.pause } : {}),
      random: options.random ?? Math.random,
    };
  }

  // ---- the account ----

  /** Reads what was saved. Every call that needs it does this itself. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const text = await this.options.storage.readAccount().catch(() => null);
      const saved = parseAccount(text);
      if (saved) {
        const me = parseKeys(await this.options.storage.readKeys().catch(() => null), this.crypto, this.options.device);
        // Without its keys this device is not on the account any more, whatever the file says.
        if (me) this.use(me, saved);
      }
      this.isLoaded = true;
      this.emit({ kind: "account" });
    })();
    return this.loaded;
  }

  get account(): ConnectAccount | undefined {
    return this.saved?.directory.account;
  }
  /** The address this device signed in at. */
  get serviceAddress(): string | undefined {
    return this.saved?.service;
  }
  get directory(): Directory | undefined {
    return this.saved?.directory;
  }
  get deviceId(): string | undefined {
    return this.me?.id;
  }
  /** Why nothing is dialed at the moment, apart from the background. */
  get problem(): { code: ConnectErrorCode; until?: number } | undefined {
    return this.gate && { code: this.gate.code, ...(this.gate.until !== undefined ? { until: this.gate.until } : {}) };
  }

  /** Sign in at `service` with GitHub: open `url` in the browser; `done` follows when the person finished there. */
  async signIn(service: string): Promise<SignIn> {
    await this.load();
    const api = this.api(service);
    const me = await this.identity();
    this.login?.cancel();
    const login = await api.startLogin(me);
    const expiresAt = Date.parse(login.expires_at) || this.clock.now() + 10 * 60_000;
    const { done, cancel } = this.awaitLogin(api, login, expiresAt, me);
    return { url: login.url, code: login.code, expiresAt, done, cancel };
  }

  /** Join through the link in a machine's QR code: no browser, and that machine lets this device in at once. */
  async redeem(link: ConnectLink): Promise<void> {
    await this.load();
    if (this.saved && this.saved.service !== link.service) throw new ConnectError("id_taken", "Sign out before joining an account at another address");
    const api = this.api(link.service);
    const me = await this.identity();
    // Remembered first: the machine may be dialed as soon as the account is known.
    this.links.set(link.machineId, { secret: link.secret, signingKey: link.signingKey, until: this.clock.now() + LINK_MS });
    const joined = await api.redeem(link.invite, me);
    if (this.saved && this.saved.directory.account.id !== joined.account.id) {
      // Somebody else's link, or another account of this person: a scan must not move the phone there unasked.
      await api.remove(me, joined.account.id, "device", me.id).catch(() => {});
      throw new ConnectError("id_taken", "Sign out before joining another account");
    }
    const named = joined.directory.machines.find((machine) => machine.id === link.machineId);
    if (named && named.signing_key !== link.signingKey) throw new ConnectError("key_changed", "The account lists another key for this machine");
    await this.joined(api, me, joined, { [link.machineId]: link.signingKey });
  }

  /** Reads the directory again. */
  async refresh(): Promise<void> {
    await this.load();
    this.refreshing ??= (async () => {
      const { service, account, me } = this.signedIn();
      this.directoryAt = this.clock.now();
      let directory: Directory;
      try {
        directory = await service.directory(me, account);
      } catch (error) {
        if (connectCode(error) === "unauthorized" && this.service === service) this.removed();
        throw error;
      }
      if (this.service === service) await this.keep({ v: 1, service: service.base, directory, keys: this.saved?.keys ?? {} });
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  /** Remove a machine or another device from the account. */
  async remove(kind: "machine" | "device", id: string): Promise<void> {
    const { service, account, me } = this.signedIn();
    await service.remove(me, account, kind, id);
    // A person said so: it may come back with another key.
    if (kind === "machine" && this.saved) delete this.saved.keys[id];
    await this.refresh();
  }

  /** Take this device off the account. Fails, and changes nothing, when the service can't be told. */
  async signOut(): Promise<void> {
    await this.load();
    const { service, account, me } = this.signedIn();
    try {
      await service.remove(me, account, "device", me.id);
    } catch (error) {
      if (connectCode(error) !== "not_found" && connectCode(error) !== "unauthorized") throw error;
    }
    await this.forget();
  }

  /** Delete the account and everything the service keeps about it. */
  async deleteAccount(): Promise<void> {
    await this.load();
    const { service, account, me } = this.signedIn();
    await service.deleteAccount(me, account);
    await this.forget();
  }

  // ---- what the machine set uses ----

  machines(): readonly ConnectMachine[] | undefined {
    if (!this.isLoaded) return undefined;
    return (this.saved?.directory.machines ?? []).map(({ id, name, os, signing_key, online }) => ({ id, name, os, signingKey: signing_key, online }));
  }

  async open(machineId: MachineId, signingKey?: string): Promise<ConnectOpened> {
    await this.load();
    if (!this.saved) return { kind: "closed", code: "signed_out" };
    let room = this.rooms.get(machineId);
    if (!room) this.rooms.set(machineId, (room = new Room(machineId, this.context)));
    await room.want(signingKey);
    if (room.state === "open" && room.signingKey) return { kind: "open", signingKey: room.signingKey, ...(room.latencyMs !== undefined ? { latencyMs: room.latencyMs } : {}) };
    return { kind: "closed", code: room.error?.code ?? "offline", ...(room.error?.until !== undefined ? { until: room.error.until } : {}) };
  }

  async session(machineId: MachineId): Promise<ConnectSession> {
    const known = this.sessions.get(machineId);
    if (known) {
      if (known.kind === "token") this.sessions.delete(machineId);
      return known;
    }
    try {
      const response = await this.fetch(`connect://${machineId}/connect/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: this.me?.id, label: this.options.device.name }),
      });
      const answer = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (response.status === 202 && answer?.waiting === true && typeof answer.code === "string" && answer.code.length <= 20) {
        const waiting: ConnectSession = { kind: "waiting", code: answer.code };
        this.sessions.set(machineId, waiting);
        void this.awaitApproval(machineId, waiting);
        return waiting;
      }
      return this.decided(machineId, response.status, answer);
    } catch (error) {
      return { kind: "failed", code: connectCode(error) };
    }
  }

  socket(url: string, _token: string, headers: Record<string, string> = {}): WebSocket {
    const target = parseConnectUrl(url);
    const room = target && this.rooms.get(target.machineId);
    const channel = room ? room.ready() : Promise.reject(new ConnectError("offline"));
    return asWebSocket(new ConnectSocket(url, target?.path || "/", Object.entries(headers), channel));
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    const target = parseConnectUrl(url);
    const channel = target && this.rooms.get(target.machineId)?.channel;
    if (!channel) throw new ConnectError("offline", "The machine cannot be reached now");
    return (await channelFetch(channel, target.path || "/", init, url)) as unknown as Response;
  }

  release(machineId: MachineId): void {
    this.rooms.get(machineId)?.release();
  }

  onChange(listener: (change: ConnectChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- the app's life ----

  /** The app went to the background: every socket closes, and nothing is dialed until `resume`. */
  suspend(): void {
    if (this.suspended) return;
    this.suspended = true;
    for (const room of this.rooms.values()) room.drop("suspended");
  }

  /** The app is back: the machines in use are dialed again at once. */
  resume(): void {
    const was = this.suspended;
    this.suspended = false;
    this.login?.resume();
    if (!was) return;
    for (const room of this.rooms.values()) room.redial();
    if (this.saved && !this.gate && this.clock.now() - this.directoryAt > DIRECTORY_EVERY_MS) void this.refresh().catch(() => {});
  }

  /** A person's tap: try now, past a daily limit or a backoff. A removed device stays removed. */
  retry(): void {
    if (this.gate?.code === "removed") return;
    this.openGate();
    for (const [id, session] of this.sessions) if (session.kind === "failed") this.sessions.delete(id);
    for (const room of this.rooms.values()) room.redial(true);
    this.emit({ kind: "limit" });
  }

  /** Close everything. The account stays. */
  dispose(): void {
    this.suspended = true;
    this.login?.cancel();
    this.clock.clearTimeout(this.gateTimer);
    for (const room of this.rooms.values()) {
      room.release();
      room.drop("disposed");
    }
    this.listeners.clear();
  }

  // ---- internals ----

  private api(service: string): ConnectService {
    const base = serviceBase(service);
    if (!base) throw new ConnectError("bad_request", "This is not an address a service can have");
    return new ConnectService(base, { crypto: this.crypto, clock: this.clock, fetch: this.options.fetch ?? ((...args) => fetch(...args)), socket: this.options.socket });
  }

  private signedIn(): { service: ConnectService; account: string; me: ConnectIdentity } {
    if (!this.service || !this.saved || !this.me) throw new ConnectError("signed_out");
    return { service: this.service, account: this.saved.directory.account.id, me: this.me };
  }

  /** This device's keys, made once. They are saved before anyone is told about them. */
  private async identity(): Promise<ConnectIdentity> {
    if (this.me) return this.me;
    const text = await this.options.storage.readKeys();
    const known = parseKeys(text, this.crypto, this.options.device);
    if (known) return (this.me = known);
    const id = this.options.device.id();
    if (!isConnectId(id)) throw new ConnectError("bad_request", "This device's id is not valid");
    const signing = randomSecret(this.crypto);
    const connect = randomSecret(this.crypto);
    await this.options.storage.writeKeys(JSON.stringify({ v: 1, id, signing: toBase64(signing), connect: toBase64(connect) }));
    const { name, os } = this.options.device;
    return (this.me = { id, name, os, signing: { secret: signing, publicKey: this.crypto.ed25519PublicKey(signing) }, connect: keyPair(this.crypto, connect) });
  }

  private use(me: ConnectIdentity, saved: SavedAccount) {
    this.me = me;
    this.saved = saved;
    if (this.service?.base !== saved.service) this.service = this.api(saved.service);
  }

  private keyOf(machineId: MachineId): string | undefined {
    const keys = this.saved?.keys;
    return keys && Object.hasOwn(keys, machineId) ? keys[machineId] : undefined;
  }

  private proved(machineId: MachineId, signingKey: string) {
    if (!this.saved || this.keyOf(machineId)) return;
    this.saved = { ...this.saved, keys: { ...this.saved.keys, [machineId]: signingKey } };
    void this.options.storage.writeAccount(JSON.stringify(this.saved)).catch(() => {});
  }

  private async joined(api: ConnectService, me: ConnectIdentity, joined: Joined, scanned: Record<MachineId, string> = {}) {
    this.service = api;
    this.directoryAt = this.clock.now();
    this.openGate();
    this.use(me, { v: 1, service: api.base, directory: joined.directory, keys: { ...this.saved?.keys, ...scanned } });
    for (const [id, room] of this.rooms) {
      if (scanned[id] && room.signingKey !== scanned[id]) room.drop("key_changed");
      // The link's secret travels in a channel's first message: one that only waits, or was refused, starts over.
      else if (scanned[id] && this.sessions.delete(id)) room.drop("scanned");
      room.redial(true);
    }
    await this.options.storage.writeAccount(JSON.stringify(this.saved));
    this.emit({ kind: "account" });
  }

  private async keep(saved: SavedAccount) {
    this.saved = saved;
    const listed = new Set(saved.directory.machines.map((machine) => machine.id));
    for (const [id, room] of this.rooms)
      if (!listed.has(id)) {
        this.rooms.delete(id);
        this.sessions.delete(id);
        room.release();
        room.drop("removed");
      }
    await this.options.storage.writeAccount(JSON.stringify(saved));
    this.emit({ kind: "account" });
  }

  private async forget() {
    for (const room of this.rooms.values()) {
      room.release();
      room.drop("signed_out");
    }
    this.rooms.clear();
    this.sessions.clear();
    this.links.clear();
    this.saved = undefined;
    this.service = undefined;
    this.openGate();
    await this.options.storage.writeAccount(null);
    this.emit({ kind: "account" });
  }

  private awaitLogin(api: ConnectService, login: Login, expiresAt: number, me: ConnectIdentity): Pick<SignIn, "done" | "cancel"> {
    let socket: WebSocket | undefined;
    let timer: unknown;
    let tries = 0;
    let over = false;
    let resolve!: () => void;
    let reject!: (error: ConnectError) => void;
    const done = new Promise<void>((ok, no) => {
      resolve = ok;
      reject = no;
    });
    const drop = () => {
      this.clock.clearTimeout(timer);
      const old = socket;
      socket = undefined;
      if (!old) return;
      old.onmessage = old.onclose = null;
      old.close();
    };
    const finish = (error?: ConnectError) => {
      if (over) return;
      over = true;
      this.clock.clearTimeout(expiry);
      drop();
      if (this.login === entry) this.login = undefined;
      if (error) reject(error);
      else resolve();
    };
    const listen = () => {
      drop();
      if (over) return;
      const opened = (socket = api.loginSocket(login));
      opened.onerror = () => {};
      opened.onmessage = (event) => {
        const result = api.loginResult(event.data);
        if (!result || over) return;
        if (result instanceof ConnectError) finish(result);
        else void this.joined(api, me, result).then(() => finish(), () => finish(new ConnectError("offline", "The account could not be saved")));
      };
      // Signing in happens in the browser, so the phone nearly always drops this socket on the way.
      opened.onclose = () => {
        if (socket !== opened) return;
        socket = undefined;
        timer = this.clock.setTimeout(listen, LOGIN_RETRY_MS[Math.min(tries++, LOGIN_RETRY_MS.length - 1)]!);
      };
    };
    const expiry = this.clock.setTimeout(() => finish(new ConnectError("expired")), Math.max(0, expiresAt - this.clock.now()));
    const entry = {
      resume: () => {
        tries = 0;
        listen();
      },
      cancel: () => {
        if (over) return;
        void api.cancelLogin(login).catch(() => {});
        finish(new ConnectError("cancelled"));
      },
    };
    this.login = entry;
    done.catch(() => {});
    listen();
    return { done, cancel: entry.cancel };
  }

  /** The machine's answer about this device's token, now or after someone decided. */
  private decided(machineId: MachineId, status: number, answer: Record<string, unknown> | undefined): ConnectSession {
    if (status === 200 && typeof answer?.token === "string" && answer.token && answer.machine_id === machineId) {
      this.links.delete(machineId);
      return { kind: "token", token: answer.token };
    }
    if (status === 403) {
      // Kept: nobody is asked again until this person taps.
      const refused: ConnectSession = { kind: "failed", code: "refused" };
      this.sessions.set(machineId, refused);
      return refused;
    }
    return { kind: "failed", code: "offline" };
  }

  private async awaitApproval(machineId: MachineId, waiting: ConnectSession) {
    let session: ConnectSession | undefined;
    try {
      const response = await this.fetch(`connect://${machineId}/connect/session/wait`);
      session = this.decided(machineId, response.status, (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined);
    } catch {
      // The channel ended first: the next `session` asks again, and the code stays the same.
    }
    const refused = session?.kind === "failed" && session.code === "refused";
    if (!refused && this.sessions.get(machineId) !== waiting) return;
    if (session?.kind === "token" || refused) {
      this.sessions.set(machineId, session!);
      this.emit({ kind: "decided", machineId });
    } else this.sessions.delete(machineId);
  }

  /** This device is off the account. Nothing is dialed again until someone signs in. */
  private removed() {
    this.openGate();
    this.gate = new ConnectError("removed");
    for (const room of this.rooms.values()) room.drop("removed");
    this.emit({ kind: "limit" });
  }

  private stopped(error: ConnectError, room: Room) {
    if (error.code === "unauthorized" || error.code === "removed") {
      this.removed();
      return;
    }
    if (error.code === "not_found") {
      // The machine left the account: the directory says so, and it leaves the list.
      void this.refresh().catch(() => {});
      return;
    }
    this.gate = error;
    this.clock.clearTimeout(this.gateTimer);
    const until = error.until ?? this.clock.now();
    // Not everyone in the same second.
    const spread = this.context.random() * 60_000;
    this.gateTimer = this.clock.setTimeout(() => {
      if (this.gate !== error) return;
      this.openGate();
      for (const other of this.rooms.values()) other.redial();
      this.emit({ kind: "limit" });
    }, until - this.clock.now() + spread);
    for (const other of this.rooms.values()) if (other !== room) other.drop(error.code);
    this.emit({ kind: "limit" });
  }

  private openGate() {
    this.gate = undefined;
    this.clock.clearTimeout(this.gateTimer);
  }

  private changed(room: Room, kind: "open" | "waiting") {
    if (this.sessions.get(room.id)?.kind === "waiting" && room.state !== "open") this.sessions.delete(room.id);
    this.emit({ kind, machineId: room.id });
  }

  private emit(change: ConnectChange) {
    for (const listener of [...this.listeners]) listener(change);
  }
}

function parseAccount(text: string | null | undefined): SavedAccount | undefined {
  if (!text) return undefined;
  try {
    const saved = JSON.parse(text) as Partial<SavedAccount>;
    const service = serviceBase(saved.service);
    const directory = parseDirectory(saved.directory);
    const keys = Object.entries(saved.keys ?? {}).filter(([id, key]) => isConnectId(id) && typeof key === "string");
    return saved.v === 1 && service && directory ? { v: 1, service, directory, keys: Object.fromEntries(keys) } : undefined;
  } catch {
    return undefined;
  }
}

function parseKeys(text: string | null | undefined, crypto: ConnectCrypto, device: ConnectClientOptions["device"]): ConnectIdentity | undefined {
  if (!text) return undefined;
  try {
    const keys = JSON.parse(text) as { v?: unknown; id?: unknown; signing?: unknown; connect?: unknown };
    const signing = typeof keys.signing === "string" ? fromBase64(keys.signing) : undefined;
    const connect = typeof keys.connect === "string" ? fromBase64(keys.connect) : undefined;
    if (keys.v !== 1 || !isConnectId(keys.id) || signing?.length !== 32 || connect?.length !== 32) return undefined;
    return { id: keys.id, name: device.name, os: device.os, signing: { secret: signing, publicKey: crypto.ed25519PublicKey(signing) }, connect: keyPair(crypto, connect) };
  } catch {
    return undefined;
  }
}
