// A stream that looks like the browser's `WebSocket`, so `KybernClient` runs on it unchanged.
import { fromUtf8 } from "./bytes.ts";
import type { Channel, ChannelStream } from "./channel.ts";

/** The close code of a credential the machine refused, as the daemon sends it on a socket of its own. */
const REFUSED = 4401;
const ABNORMAL = 1006;

/** The close code that stands for a stream's reset code. A machine may name the WebSocket's own code. */
function closeCode(reset: string, relayed: boolean): number {
  const number = Number(reset);
  if (Number.isInteger(number) && number >= 1000 && number < 5000) return number;
  // Through a member, the refusal may be about the member's own token: the client asks which (`probeAuth`).
  return !relayed && (reset === "401" || reset === "403") ? REFUSED : ABNORMAL;
}

type Listener = (event: never) => void;

export class ConnectSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  readyState: 0 | 1 | 2 | 3 = 0;
  onopen: ((event: never) => void) | null = null;
  onmessage: ((event: never) => void) | null = null;
  onerror: ((event: never) => void) | null = null;
  onclose: ((event: never) => void) | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();
  private stream: ChannelStream | undefined;

  /**
   * `channel` resolves when the machine can be reached; until then the socket is connecting. It opens together with
   * its stream, without waiting for an answer, so the first request travels in the same message; a machine that
   * refuses the stream closes the socket.
   */
  constructor(url: string, path: string, headers: [string, string][], channel: Promise<Channel>) {
    this.url = url;
    const relayed = path.startsWith("/relay/");
    channel.then(
      (ready) => {
        if (this.readyState !== 0) return;
        this.stream = ready.open(
          { kind: "ws", path, headers },
          {
            onText: (body) => this.message(body, true),
            onBinary: (body) => this.message(body, false),
            onEnd: () => {
              this.stream?.end();
              this.finish(1000, "");
            },
            onReset: (code) => this.finish(closeCode(code, relayed), code),
            onHead: ({ status }) => {
              if (status < 400) return;
              this.stream?.reset("closed");
              this.finish(closeCode(String(status), relayed), String(status));
            },
          },
        );
        if (!this.stream) {
          this.finish(ABNORMAL, "too many streams");
          return;
        }
        this.readyState = 1;
        this.emit("open", {});
      },
      () => this.finish(ABNORMAL, "unreachable"),
    );
  }

  get bufferedAmount() {
    return this.stream?.buffered ?? 0;
  }

  send(data: string | ArrayBufferLike | ArrayBufferView) {
    if (this.readyState === 0) throw new Error("The connection is not open yet");
    if (this.readyState !== 1) return;
    if (typeof data === "string") this.stream!.text(data);
    else if (ArrayBuffer.isView(data)) this.stream!.binary(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    else this.stream!.binary(new Uint8Array(data));
  }

  close(_code?: number, _reason?: string) {
    if (this.readyState >= 2) return;
    this.stream?.reset("closed");
    this.readyState = 2;
    queueMicrotask(() => this.finish(1000, ""));
  }

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  private message(body: Uint8Array, text: boolean) {
    this.stream!.consumed(body.length);
    if (this.readyState !== 1) return;
    // A copy for binary: the frame's bytes may share memory with the frames beside it.
    this.emit("message", { data: text ? fromUtf8(body) : body.slice().buffer });
  }

  private finish(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: code === 1000 });
  }

  private emit(type: "open" | "message" | "close", fields: object) {
    const event = { type, target: this, ...fields } as never;
    for (const handler of [this[`on${type}`], ...(this.listeners.get(type) ?? [])]) {
      if (!handler) continue;
      try {
        handler.call(this, event);
      } catch (error) {
        // As with a real socket, a handler that throws does not take the connection with it.
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  }
}

export const asWebSocket = (socket: ConnectSocket): WebSocket => socket as unknown as WebSocket;
