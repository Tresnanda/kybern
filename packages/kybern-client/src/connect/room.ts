// This device's socket to one machine's room, and the encrypted channel over it. The room redials by itself while it is
// wanted, at the contract's pace; a machine that is not linked is waited for on the open socket, without asking again.
import type { Clock } from "../machines.ts";
import { fromUtf8, keyFromBase64, utf8 } from "./bytes.ts";
import { Channel } from "./channel.ts";
import type { ConnectCrypto } from "./crypto.ts";
import { ConnectError, type ConnectErrorCode } from "./errors.ts";
import { PeerHandshake, connectPrologue } from "./noise.ts";
import { RELAY_PROTOCOL, certificateHolds, nextUtcDay, type ConnectIdentity, type DirectoryMachine } from "./service.ts";

const DIAL_TIMEOUT_MS = 15_000;
export const PING_MS = 30_000;
/** How soon a ping must be answered. The service answers without waking the room. */
const PONG_MS = 10_000;
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000];
/** A channel that lasted this long was a good one: the next retry starts at one second again. */
const SETTLED_MS = 60_000;

/** What the room needs from the client that owns it. */
export interface RoomContext {
  readonly crypto: ConnectCrypto;
  readonly clock: Clock;
  identity(): ConnectIdentity | undefined;
  /** The machine in the last directory. */
  machine(id: string): DirectoryMachine | undefined;
  openSocket(id: string): Promise<WebSocket>;
  /** The secret of the link this device scanned on the machine that holds `signingKey`, for message 1. */
  invite(id: string, signingKey: string): string | undefined;
  /** The signing key the machine is known by on this device. Another one is refused. */
  known(id: string): string | undefined;
  /** The machine holds this key: what it is known by from now on. */
  proved(id: string, signingKey: string): void;
  /** Nothing may be dialed now, and why. */
  refusal(): ConnectError | undefined;
  /** A limit or a switch of the whole service, or this device's removal. */
  stopped(error: ConnectError, room: Room): void;
  /** The channel opened, or the machine left. */
  changed(room: Room, kind: "open" | "waiting"): void;
  pause?: () => Promise<void>;
  random(): number;
}

type State = "idle" | "dialing" | "waiting" | "open" | "resting";

export class Room {
  readonly id: string;
  state: State = "idle";
  channel: Channel | undefined;
  /** The signing key the open channel's machine proved. */
  signingKey: string | undefined;
  latencyMs: number | undefined;
  error: ConnectError | undefined;
  private readonly context: RoomContext;
  private wanted = false;
  /** The service said this device or machine was removed: only a person starts this again. */
  private halted = false;
  private pinned: string | undefined;
  private socket: WebSocket | undefined;
  /** Bumped for every dial and every handshake: whatever belongs to an older one is ignored. */
  private epoch = 0;
  private handshake: { read(message: Uint8Array): void } | undefined;
  private failures = 0;
  private openedAt: number | undefined;
  private timer: unknown;
  private pingTimer: unknown;
  private dialTimer: unknown;
  private readonly settled = new Set<() => void>();

  constructor(id: string, context: RoomContext) {
    this.id = id;
    this.context = context;
  }

  /** Dial if nothing is under way. Resolves once the channel is open, the machine is waited for, or this try failed. */
  async want(signingKey?: string): Promise<void> {
    this.wanted = true;
    if (signingKey) this.pinned = signingKey;
    if (this.state === "open" && signingKey && this.signingKey !== signingKey) this.fail(new ConnectError("key_changed"));
    if (this.state === "idle" && !this.halted) void this.dial();
    if (this.state === "dialing") await new Promise<void>((resolve) => this.settled.add(resolve));
  }

  /** The channel, now or as soon as the machine can be reached again. Rejects when the room is given up. */
  async ready(): Promise<Channel> {
    while (this.wanted) {
      if (this.channel && !this.channel.closed) return this.channel;
      if (this.state === "idle" && !this.halted) void this.dial();
      await new Promise<void>((resolve) => this.settled.add(resolve));
    }
    throw new ConnectError("channel_closed");
  }

  /** Close when the last stream ended. */
  release() {
    this.wanted = false;
    this.closeIfIdle();
  }

  /** Dial again now, out of the backoff. `tapped`: a person asked. */
  redial(tapped = false) {
    if (tapped) this.halted = false;
    this.failures = 0;
    if (!this.halted && this.wanted && (this.state === "resting" || this.state === "idle")) void this.dial();
  }

  /** Close the socket. It is dialed again only by `redial` or `want`. */
  drop(reason: string) {
    this.stop(reason);
    this.state = "idle";
    this.settle();
  }

  private closeIfIdle() {
    if (!this.wanted && !this.channel?.openStreams) this.drop("unused");
  }

  private async dial() {
    this.context.clock.clearTimeout(this.timer);
    const refusal = this.context.refusal();
    if (refusal) {
      this.error = refusal;
      this.state = "idle";
      this.settle();
      return;
    }
    const machine = this.context.machine(this.id);
    if (!machine) {
      this.rest(new ConnectError("not_found"));
      return;
    }
    const known = this.context.known(this.id);
    if ((this.pinned && machine.signing_key !== this.pinned) || (known && machine.signing_key !== known) || !certificateHolds(this.context.crypto, machine)) {
      this.rest(new ConnectError("key_changed"));
      return;
    }
    const epoch = ++this.epoch;
    this.state = "dialing";
    this.error = undefined;
    const started = this.context.clock.now();
    this.dialTimer = this.context.clock.setTimeout(() => this.fail(new ConnectError("offline", "The service did not answer in time")), DIAL_TIMEOUT_MS);
    let socket: WebSocket;
    try {
      socket = await this.context.openSocket(this.id);
    } catch (error) {
      if (epoch === this.epoch) this.fail(error instanceof ConnectError ? error : new ConnectError("offline"));
      return;
    }
    if (epoch !== this.epoch) {
      socket.close();
      return;
    }
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onerror = () => {}; // `onclose` follows and says more.
    socket.onopen = () => {
      if (this.socket === socket && socket.protocol && socket.protocol !== RELAY_PROTOCOL) this.fail(new ConnectError("offline", "The service speaks another version"));
      else if (this.socket === socket) this.ping(socket);
    };
    socket.onclose = (event) => {
      if (this.socket === socket) this.closed(event.code);
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.heard();
      const data: unknown = event.data;
      if (typeof data !== "string") {
        const bytes = new Uint8Array(data as ArrayBuffer);
        if (this.handshake) this.handshake.read(bytes);
        else this.channel?.receive(bytes);
        return;
      }
      if (data === "q") return;
      let type: unknown;
      try {
        type = (JSON.parse(data) as { t?: unknown }).t;
      } catch {
        return;
      }
      if (type === "waiting") this.wait();
      else if (type === "ready") void this.shake(socket, machine, this.state === "dialing" ? started : undefined);
    };
  }

  /** The machine is not linked. The socket stays, and `ready` comes on it. */
  private wait() {
    this.endChannel("waiting");
    this.context.clock.clearTimeout(this.dialTimer);
    this.state = "waiting";
    this.error = new ConnectError("waiting");
    this.settle();
    this.context.changed(this, "waiting");
  }

  private async shake(socket: WebSocket, machine: DirectoryMachine, started: number | undefined) {
    const me = this.context.identity();
    const host = keyFromBase64(machine.connect_key);
    if (!me || !host) return;
    this.endChannel("replaced");
    const epoch = ++this.epoch;
    const { crypto, clock } = this.context;
    const since = started ?? clock.now();
    clock.clearTimeout(this.dialTimer);
    this.dialTimer = clock.setTimeout(() => this.fail(new ConnectError("offline", "The machine did not answer in time")), DIAL_TIMEOUT_MS);
    this.state = "dialing";
    const handshake = new PeerHandshake({ crypto, prologue: connectPrologue(machine.id, me.id), static: me.connect, remoteStatic: host, ...(this.context.pause ? { pause: this.context.pause } : {}) });
    const answer = new Promise<Uint8Array>((resolve) => (this.handshake = { read: resolve }));
    try {
      const invite = this.context.invite(machine.id, machine.signing_key);
      const first = await handshake.write(utf8(JSON.stringify({ v: 1, ...(invite ? { invite } : {}) })));
      if (epoch !== this.epoch) return;
      socket.send(first as Uint8Array<ArrayBuffer>);
      const message = await answer;
      // Transport messages can follow on its heels: they wait until the keys are there.
      const early: Uint8Array[] = [];
      if (epoch === this.epoch) this.handshake = { read: (bytes) => void early.push(bytes) };
      const { payload, keys } = await handshake.read(message);
      if (epoch !== this.epoch) return;
      const said = JSON.parse(fromUtf8(payload)) as { v?: unknown; error?: unknown };
      if (said.error === "unknown_peer") throw new ConnectError("unknown_peer");
      if (said.error || said.v !== 1) throw new ConnectError("version");
      clock.clearTimeout(this.dialTimer);
      const channel = new Channel({
        keys,
        clock,
        send: (bytes) => socket.send(bytes),
        ...(this.context.pause ? { pause: this.context.pause } : {}),
        onClose: () => {
          if (this.channel === channel) this.fail(new ConnectError("channel_closed"));
        },
      });
      channel.onIdle = () => {
        if (this.channel === channel) this.closeIfIdle();
      };
      this.handshake = undefined;
      this.channel = channel;
      this.signingKey = machine.signing_key;
      this.context.proved(machine.id, machine.signing_key);
      this.latencyMs = clock.now() - since;
      this.openedAt = clock.now();
      this.error = undefined;
      this.state = "open";
      for (const bytes of early) channel.receive(bytes);
      this.settle();
      this.context.changed(this, "open");
    } catch (error) {
      if (epoch === this.epoch) this.fail(error instanceof ConnectError ? error : new ConnectError("offline", "The machine could not be verified"));
    }
  }

  private closed(code: number) {
    const now = this.context.clock.now();
    const limit: Partial<Record<number, ConnectErrorCode>> = { 4004: "person_limit", 4005: "service_limit", 4006: "relay_off" };
    const daily = limit[code];
    if (code === 1001) {
      // The machine is off the account, this device is not.
      this.stop("stopped");
      this.state = "idle";
      this.halted = true;
      this.error = new ConnectError("not_found");
      this.context.stopped(this.error, this);
      this.settle();
      return;
    }
    if (daily || code === 4003) {
      const error = new ConnectError(daily ?? "removed", undefined, daily ? nextUtcDay(now) : undefined);
      this.stop("stopped");
      this.state = "idle";
      this.halted = error.code === "removed";
      this.error = error;
      this.context.stopped(error, this);
      this.settle();
      return;
    }
    this.fail(new ConnectError("offline", `The connection closed (${code})`));
  }

  /** This try is over; the next one comes after the backoff. */
  private fail(error: ConnectError) {
    const final = error.code === "person_limit" || error.code === "service_limit" || error.code === "relay_off" || error.code === "unauthorized";
    this.stop(error.code);
    if (final) {
      this.state = "idle";
      this.halted = error.code === "unauthorized";
      this.error = error;
      this.context.stopped(error, this);
      this.settle();
    } else this.rest(error);
  }

  private rest(error: ConnectError) {
    const { clock } = this.context;
    this.error = error;
    if (this.openedAt !== undefined && clock.now() - this.openedAt >= SETTLED_MS) this.failures = 0;
    this.openedAt = undefined;
    this.state = "resting";
    this.settle();
    const delay = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]!;
    clock.clearTimeout(this.timer);
    this.timer = clock.setTimeout(
      () => {
        if (this.state !== "resting") return;
        this.state = "idle";
        if (this.wanted) void this.dial();
      },
      delay * (0.5 + this.context.random() / 2),
    );
  }

  private stop(reason: string) {
    const { clock } = this.context;
    this.epoch++;
    clock.clearTimeout(this.timer);
    clock.clearTimeout(this.dialTimer);
    clock.clearTimeout(this.pingTimer);
    const socket = this.socket;
    this.socket = undefined;
    this.endChannel(reason);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    }
  }

  private endChannel(reason: string) {
    this.handshake = undefined;
    const channel = this.channel;
    this.channel = undefined;
    channel?.close(reason);
  }

  private settle() {
    const waiting = [...this.settled];
    this.settled.clear();
    for (const resolve of waiting) resolve();
  }

  // ---- keep-alive: the text `p`, answered `q` by the service without waking the room ----

  private ping(socket: WebSocket) {
    const { clock } = this.context;
    clock.clearTimeout(this.pingTimer);
    this.pingTimer = clock.setTimeout(() => {
      socket.send("p");
      this.pingTimer = clock.setTimeout(() => this.fail(new ConnectError("offline", "The service stopped answering")), PONG_MS);
    }, PING_MS);
  }
  private heard() {
    if (this.socket) this.ping(this.socket);
  }
}

