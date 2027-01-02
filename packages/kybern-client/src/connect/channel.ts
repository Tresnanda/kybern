// The streams of one encrypted connection, over whatever carries whole relay messages. It knows frames, credit and when
// to send; who the two sides are was settled by the handshake (`noise.ts`), and the socket belongs to `rooms.ts`.
//
// Every relay message counts against the account's daily allowance, so frames are collected: one message every 250 ms,
// every 30 ms while the other side has just sent something, and at once after a quiet moment.
import type { Clock } from "../machines.ts";
import { concat, fromUtf8, utf8 } from "./bytes.ts";
import { FRAME, FrameReader, MAX_MESSAGE_PLAINTEXT, encodeFrame, sealMessage, splitRecords, type Frame } from "./frames.ts";
import type { TransportKeys } from "./noise.ts";

/** What a sender may have outstanding per stream and direction before the other side returns credit. */
export const WINDOW = 4 * 1024 * 1024;
export const MAX_STREAMS = 32;
export const MAX_BODY_PIECE = 256 * 1024;
export const SEND_EVERY_MS = 250;
/** The pace for `LIVELY_MS` after the other side sent something. */
export const SEND_LIVELY_MS = 30;
export const LIVELY_MS = 1_000;
/** This much waiting is sent without waiting for the pace. */
export const SEND_AT_ONCE = 256 * 1024;
/** After this much decrypting in one go the app gets a turn. */
const WORK_SLICE = 32 * 1024;
const EMPTY = new Uint8Array(0);

export interface OpenFrame {
  kind: "ws" | "http";
  method?: string;
  path: string;
  headers: [string, string][];
}
export interface HeadFrame {
  status: number;
  headers: [string, string][];
}

/** What a stream's owner hears. After `onEnd` nothing more arrives; `onReset` is the last call of all. */
export interface StreamEvents {
  onHead?(head: HeadFrame): void;
  onText?(body: Uint8Array): void;
  onBinary?(body: Uint8Array): void;
  onEnd?(): void;
  /** `code` names why: the other side's, or `channel_closed` when the whole channel went. */
  onReset?(code: string): void;
}

export interface ChannelOptions {
  keys: TransportKeys;
  /** Puts one relay message on the socket. */
  send(message: Uint8Array<ArrayBuffer>): void;
  clock: Clock;
  /** The channel is over. Called once; every stream was reset first. */
  onClose?(reason: string): void;
  /** Answers streams the other side opens: the host's side. Without it they are refused. */
  onOpen?(stream: ChannelStream, open: OpenFrame): StreamEvents | undefined;
  /** Gives the app a turn between pieces of work. */
  pause?: () => Promise<void>;
}

const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export class ChannelStream {
  readonly id: number;
  /** Set by whoever opened the stream. */
  events: StreamEvents = {};
  private readonly channel: Channel;
  private credit = WINDOW;
  private readonly waiting: { type: number; body: Uint8Array }[] = [];
  private waitingBytes = 0;
  private readonly roomWaiters: (() => void)[] = [];
  /** Bytes that arrived and were not yet given back as credit, and those of them already used. */
  private outstanding = 0;
  private used = 0;
  private sentEnd = false;
  private gotEnd = false;
  private over = false;

  constructor(channel: Channel, id: number) {
    this.channel = channel;
    this.id = id;
  }

  get closed() {
    return this.over;
  }
  /** Bytes waiting for credit. */
  get buffered() {
    return this.waitingBytes;
  }

  head(head: HeadFrame) {
    this.write(FRAME.head, utf8(JSON.stringify(head)));
  }
  text(text: string) {
    this.write(FRAME.text, utf8(text));
  }
  binary(body: Uint8Array) {
    this.write(FRAME.binary, body);
  }
  end() {
    if (this.sentEnd || this.over) return;
    this.write(FRAME.end, EMPTY);
    this.sentEnd = true;
    this.maybeDone();
  }

  /** End both directions now. */
  reset(code: string) {
    if (this.over) return;
    this.finish();
    this.channel.enqueue(FRAME.reset, this.id, utf8(JSON.stringify({ code })));
  }

  /** Resolves once everything written so far was let through by credit, so a large body never piles up in memory. */
  async room(): Promise<void> {
    while (this.waiting.length && !this.over) await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
  }

  /** The owner is done with `bytes` of what arrived. Credit goes back once half the window was used. */
  consumed(bytes: number) {
    this.used += bytes;
    if (this.over || this.gotEnd || this.used < WINDOW / 2) return;
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, this.used);
    this.outstanding -= this.used;
    this.used = 0;
    this.channel.enqueue(FRAME.credit, this.id, credit);
  }

  private write(type: number, body: Uint8Array) {
    if (this.over || this.sentEnd) return;
    const counted = type === FRAME.binary || type === FRAME.text;
    // A frame goes out while any credit is left, so a message larger than the window still passes.
    if (this.waiting.length || (counted && this.credit <= 0)) {
      this.waiting.push({ type, body });
      this.waitingBytes += body.length;
      return;
    }
    if (counted) this.credit -= body.length;
    this.channel.enqueue(type, this.id, body);
  }

  /** @internal A frame for this stream arrived. */
  receive(frame: Frame) {
    if (this.over) return;
    const { type, body } = frame;
    if (type === FRAME.credit) {
      if (body.length !== 4) throw new Error("A credit frame has the wrong length");
      this.credit += new DataView(body.buffer, body.byteOffset, 4).getUint32(0);
      while (this.waiting.length && (this.credit > 0 || !isCounted(this.waiting[0]!.type))) {
        const next = this.waiting.shift()!;
        this.waitingBytes -= next.body.length;
        if (isCounted(next.type)) this.credit -= next.body.length;
        this.channel.enqueue(next.type, this.id, next.body);
      }
      if (!this.waiting.length) for (const resolve of this.roomWaiters.splice(0)) resolve();
      this.maybeDone();
      return;
    }
    if (type === FRAME.reset) {
      this.finish();
      this.events.onReset?.(resetCode(body));
      return;
    }
    if (this.gotEnd) return;
    if (isCounted(type)) {
      if (this.outstanding >= WINDOW) {
        this.reset("flow_control");
        this.events.onReset?.("flow_control");
        return;
      }
      this.outstanding += body.length;
      if (type === FRAME.text) this.events.onText?.(body);
      else this.events.onBinary?.(body);
    } else if (type === FRAME.head) {
      const head = json(body) as Partial<HeadFrame> | undefined;
      if (typeof head?.status !== "number") throw new Error("A head frame is not valid");
      this.events.onHead?.({ status: head.status, headers: headerPairs(head.headers) });
    } else if (type === FRAME.end) {
      this.gotEnd = true;
      this.events.onEnd?.();
      this.maybeDone();
    }
  }

  /** @internal The channel is gone. */
  abort(code: string) {
    if (this.over) return;
    this.finish();
    this.events.onReset?.(code);
  }

  private maybeDone() {
    if (this.sentEnd && this.gotEnd && !this.waiting.length) this.finish();
  }
  private finish() {
    this.over = true;
    this.waiting.length = 0;
    this.waitingBytes = 0;
    for (const resolve of this.roomWaiters.splice(0)) resolve();
    this.channel.forget(this);
  }
}

const isCounted = (type: number) => type === FRAME.binary || type === FRAME.text;

function json(body: Uint8Array): unknown {
  try {
    return JSON.parse(fromUtf8(body));
  } catch {
    return undefined;
  }
}
/** The code of a reset; the HTTP status instead when the machine says a WebSocket was refused with one. */
function resetCode(body: Uint8Array): string {
  const { code, status } = (json(body) ?? {}) as { code?: unknown; status?: unknown };
  if (typeof status === "number") return String(status);
  return typeof code === "string" || typeof code === "number" ? String(code) : "reset";
}
function headerPairs(value: unknown): [string, string][] {
  if (!Array.isArray(value)) return [];
  return value.filter((pair): pair is [string, string] => Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string");
}

export class Channel {
  private readonly options: ChannelOptions;
  private readonly streams = new Map<number, ChannelStream>();
  private readonly slotWaiters: (() => void)[] = [];
  private nextId = 1;
  private readonly pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private sending = false;
  private flushQueued = false;
  private timer: unknown;
  private timerAt = 0;
  private lastSent = -Infinity;
  private lastHeard = -Infinity;
  private readonly inbox: Uint8Array[] = [];
  private reading = false;
  private sliceBytes = 0;
  private readonly reader = new FrameReader();
  private over = false;
  /** Relay messages and bytes, for the measurements and the cost tests. */
  readonly counted = { sent: 0, received: 0, sentBytes: 0, receivedBytes: 0 };

  constructor(options: ChannelOptions) {
    this.options = options;
  }

  get closed() {
    return this.over;
  }
  get openStreams() {
    return this.streams.size;
  }

  /** Opens a stream at once; `undefined` when 32 are open already. */
  open(open: OpenFrame, events: StreamEvents): ChannelStream | undefined {
    if (this.over || this.streams.size >= MAX_STREAMS) return undefined;
    const stream = new ChannelStream(this, this.nextId);
    this.nextId += 2;
    stream.events = events;
    this.streams.set(stream.id, stream);
    this.enqueue(FRAME.open, stream.id, utf8(JSON.stringify(open)));
    return stream;
  }

  /** Resolves when fewer than `limit` streams are open, or the channel is closed. */
  async slot(limit = MAX_STREAMS): Promise<void> {
    while (!this.over && this.streams.size >= limit) await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
  }

  /** One relay message from the socket. They are read strictly in order, a slice of work at a time. */
  receive(message: Uint8Array) {
    if (this.over) return;
    this.counted.received++;
    this.counted.receivedBytes += message.length;
    this.lastHeard = this.options.clock.now();
    this.inbox.push(message);
    if (!this.reading) void this.read();
    // What was waiting for the slower pace may go sooner now.
    this.schedule();
  }

  close(reason = "closed") {
    if (this.over) return;
    this.over = true;
    this.options.clock.clearTimeout(this.timer);
    this.pending.length = 0;
    this.inbox.length = 0;
    for (const stream of [...this.streams.values()]) stream.abort("channel_closed");
    for (const resolve of this.slotWaiters.splice(0)) resolve();
    this.options.onClose?.(reason);
  }

  // ---- sending ----

  /** @internal */
  enqueue(type: number, stream: number, body: Uint8Array) {
    if (this.over) return;
    const frame = encodeFrame(type, stream, body);
    this.pending.push(frame);
    this.pendingBytes += frame.length;
    this.schedule();
  }

  private schedule() {
    if (this.over || this.sending || this.flushQueued || !this.pendingBytes) return;
    const { clock } = this.options;
    const now = clock.now();
    const pace = now - this.lastHeard < LIVELY_MS ? SEND_LIVELY_MS : SEND_EVERY_MS;
    const at = this.pendingBytes >= SEND_AT_ONCE ? now : this.lastSent + pace;
    if (at <= now) {
      // After the current turn, so calls made together share one message.
      clock.clearTimeout(this.timer);
      this.timer = undefined;
      this.flushQueued = true;
      queueMicrotask(() => {
        this.flushQueued = false;
        void this.flush();
      });
      return;
    }
    if (this.timer !== undefined && this.timerAt <= at) return;
    clock.clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = clock.setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, at - now);
  }

  private async flush() {
    if (this.over || this.sending || !this.pendingBytes) return;
    this.sending = true;
    this.lastSent = this.options.clock.now();
    try {
      const plaintext = this.take();
      const message = await sealMessage(this.options.keys.send, plaintext, this.options.pause ?? nextTurn);
      if (this.over) return;
      this.counted.sent++;
      this.counted.sentBytes += message.length;
      this.options.send(message);
    } catch {
      this.close("send_failed");
    } finally {
      this.sending = false;
      this.schedule();
    }
  }

  /** The frames waiting, as many as one relay message holds. A frame may continue in the next one. */
  private take(): Uint8Array {
    if (this.pendingBytes <= MAX_MESSAGE_PLAINTEXT) {
      const all = this.pending.length === 1 ? this.pending[0]! : concat(...this.pending);
      this.pending.length = 0;
      this.pendingBytes = 0;
      return all;
    }
    const parts: Uint8Array[] = [];
    let left = MAX_MESSAGE_PLAINTEXT;
    while (left > 0) {
      const first = this.pending[0]!;
      if (first.length > left) {
        parts.push(first.subarray(0, left));
        this.pending[0] = first.subarray(left);
        left = 0;
      } else {
        parts.push(first);
        this.pending.shift();
        left -= first.length;
      }
    }
    this.pendingBytes -= MAX_MESSAGE_PLAINTEXT;
    return concat(...parts);
  }

  // ---- receiving ----

  private async read() {
    this.reading = true;
    try {
      while (this.inbox.length && !this.over) {
        for (const record of splitRecords(this.inbox.shift()!)) {
          if (this.over) return;
          if (this.sliceBytes && this.sliceBytes + record.length > WORK_SLICE) {
            this.sliceBytes = 0;
            await (this.options.pause ?? nextTurn)();
            if (this.over) return;
          }
          this.sliceBytes += record.length;
          for (const frame of this.reader.push(this.options.keys.receive.decrypt(record))) {
            this.deliver(frame);
            if (this.over) return;
          }
        }
      }
    } catch {
      this.close("bad_message");
    } finally {
      this.reading = false;
      if (!this.inbox.length) this.sliceBytes = 0;
    }
  }

  private deliver(frame: Frame) {
    const stream = this.streams.get(frame.stream);
    if (stream) {
      stream.receive(frame);
      return;
    }
    // Frames of a stream that just ended are still on their way: nobody waits for them.
    if (frame.type !== FRAME.open) return;
    const open = json(frame.body) as OpenFrame | undefined;
    const answered = new ChannelStream(this, frame.stream);
    if (!this.options.onOpen || !open || typeof open.path !== "string" || this.streams.size >= MAX_STREAMS) {
      answered.reset("refused");
      return;
    }
    this.streams.set(frame.stream, answered);
    const events = this.options.onOpen(answered, open);
    if (events) answered.events = events;
  }

  /** @internal */
  forget(stream: ChannelStream) {
    if (this.streams.get(stream.id) !== stream) return;
    this.streams.delete(stream.id);
    this.slotWaiters.shift()?.();
    this.onIdle?.();
  }
  /** Called whenever a stream ended. */
  onIdle?: () => void;
}
