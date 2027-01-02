// HTTP requests over a channel: a function shaped like `fetch`, bounded to the contract's 25 MiB each way and
// cancellable at any point.
import { concat, fromUtf8, utf8 } from "./bytes.ts";
import { MAX_BODY_PIECE, MAX_STREAMS, type Channel, type ChannelStream, type HeadFrame } from "./channel.ts";
import { ConnectError } from "./errors.ts";

export const MAX_BODY = 25 * 1024 * 1024;
/** Streams kept free for the machine's own WebSocket while many pictures load. */
const RESERVED = 4;

const tooBig = () => new ConnectError("file_too_big", "Files over 25 MB cannot go through Kybern Connect");

/** What callers use of a `Response`, and `chunks` for writing a body to a file as it arrives. */
export class ConnectResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly statusText = "";
  readonly headers: Headers;
  readonly url: string;
  readonly redirected = false;
  readonly type = "basic";
  bodyUsed = false;
  private readonly source: AsyncIterable<Uint8Array>;

  constructor(url: string, head: HeadFrame, source: AsyncIterable<Uint8Array>) {
    this.url = url;
    this.status = head.status;
    this.ok = head.status >= 200 && head.status < 300;
    this.headers = new Headers();
    for (const [name, value] of head.headers) {
      try {
        this.headers.append(name, value);
      } catch {
        // A header this platform cannot hold is left out.
      }
    }
    this.source = source;
  }

  /** The body, piece by piece as it arrives. Stopping early cancels the request. */
  chunks(): AsyncIterable<Uint8Array> {
    if (this.bodyUsed) throw new TypeError("The body was already read");
    this.bodyUsed = true;
    return this.source;
  }
  async bytes(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for await (const part of this.chunks()) parts.push(part);
    return concat(...parts);
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    return (await this.bytes()).buffer as ArrayBuffer;
  }
  async text(): Promise<string> {
    return fromUtf8(await this.bytes());
  }
  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }
  async blob(): Promise<Blob> {
    return new Blob([await this.arrayBuffer()], { type: this.headers.get("content-type") ?? "" });
  }
}

function headerList(init: RequestInit["headers"]): [string, string][] {
  const out: [string, string][] = [];
  new Headers(init).forEach((value, name) => out.push([name, value]));
  return out;
}

async function bodyBytes(body: RequestInit["body"]): Promise<Uint8Array> {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (typeof body === "string") return utf8(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    if (body.size > MAX_BODY) throw tooBig();
    return new Uint8Array(await body.arrayBuffer());
  }
  throw new TypeError("This kind of request body cannot go through Kybern Connect");
}

/** One request at `path` on the machine at the other end of `channel`. */
export async function channelFetch(channel: Channel, path: string, init: RequestInit = {}, url = path): Promise<ConnectResponse> {
  const signal = init.signal ?? undefined;
  const cancelled = () => (signal?.reason instanceof Error ? signal.reason : new ConnectError("cancelled"));
  if (signal?.aborted) throw cancelled();
  const method = (init.method ?? "GET").toUpperCase();
  const body = await bodyBytes(init.body);
  if (body.length > MAX_BODY) throw tooBig();
  // Checked again after each wait: another request may have been quicker.
  while (!channel.closed && channel.openStreams >= MAX_STREAMS - RESERVED) await channel.slot(MAX_STREAMS - RESERVED);
  if (signal?.aborted) throw cancelled();

  const parts: Uint8Array[] = [];
  let received = 0;
  let ended = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  let resolveHead!: (head: HeadFrame) => void;
  let rejectHead!: (error: Error) => void;
  const head = new Promise<HeadFrame>((resolve, reject) => {
    resolveHead = resolve;
    rejectHead = reject;
  });
  const fail = (error: Error, code?: string) => {
    if (failure || ended) return;
    failure = error;
    if (code) stream?.reset(code);
    signal?.removeEventListener("abort", abort);
    rejectHead(error);
    wake?.();
  };
  const abort = () => fail(cancelled(), "cancelled");

  const stream: ChannelStream | undefined = channel.open(
    { kind: "http", method, path, headers: headerList(init.headers) },
    {
      onHead: (value) => {
        const length = Number(value.headers.find(([name]) => name.toLowerCase() === "content-length")?.[1]);
        if (length > MAX_BODY) fail(tooBig(), "too_big");
        else resolveHead(value);
      },
      onBinary: (piece) => {
        received += piece.length;
        if (received > MAX_BODY) {
          fail(tooBig(), "too_big");
          return;
        }
        // A copy, so a small piece does not keep the whole message it came in.
        parts.push(piece.slice());
        wake?.();
      },
      onEnd: () => {
        if (failure) return;
        ended = true;
        signal?.removeEventListener("abort", abort);
        rejectHead(new ConnectError("channel_closed", "The machine ended the request without an answer"));
        stream?.end();
        wake?.();
      },
      onReset: (code) => fail(code === "too_big" ? tooBig() : new ConnectError("channel_closed", `The request was interrupted (${code})`)),
    },
  );
  if (!stream) throw new ConnectError("channel_closed", "The connection closed before the request was sent");
  signal?.addEventListener("abort", abort, { once: true });

  const upload = async () => {
    for (let at = 0; at < body.length && !stream.closed; at += MAX_BODY_PIECE) {
      stream.binary(body.subarray(at, at + MAX_BODY_PIECE));
      await stream.room();
    }
    stream.end();
  };
  if (body.length) void upload();
  else stream.end();

  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        const part = parts.shift();
        if (part) {
          stream!.consumed(part.length);
          yield part;
        } else if (failure) throw failure;
        else if (ended) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    } finally {
      if (!ended) fail(new ConnectError("cancelled"), "cancelled");
    }
  }
  return new ConnectResponse(url, await head, chunks());
}
