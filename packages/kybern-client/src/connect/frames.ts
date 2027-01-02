// Records and frames, as bytes. A relay message is one or more records, `length (u16 BE) ‖ ciphertext`; the records'
// plaintexts, in order, are one stream of frames, `type (u8) ‖ stream (u32 BE) ‖ length (u32 BE) ‖ body`.
import type { CipherState } from "./noise.ts";

export const FRAME = { open: 1, head: 2, binary: 3, text: 4, end: 5, reset: 6, credit: 7 } as const;
export type FrameType = (typeof FRAME)[keyof typeof FRAME];

export interface Frame {
  type: number;
  stream: number;
  body: Uint8Array;
}

export const MAX_RELAY_MESSAGE = 1024 * 1024;
export const MAX_RECORD = 65_535;
const TAG = 16;
/**
 * The plaintext this side puts in one record. The contract allows 65,519 bytes; a record is the smallest piece that can
 * be encrypted or decrypted without a break, and at 16 KiB that is a few milliseconds on a phone.
 */
export const RECORD_PLAINTEXT = 16 * 1024;
export const HEADER = 9;
/** A whole WebSocket message this side takes. The daemon's own largest answers stay far below it. */
export const MAX_SOCKET_MESSAGE = 64 * 1024 * 1024;
const MAX_CONTROL = 256 * 1024;

export function encodeFrame(type: number, stream: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + body.length);
  const view = new DataView(out.buffer);
  out[0] = type;
  view.setUint32(1, stream);
  view.setUint32(5, body.length);
  out.set(body, HEADER);
  return out;
}

/** The relay message size that `plaintext` bytes of frames become. */
export const sealedSize = (plaintext: number, record = RECORD_PLAINTEXT) => plaintext + Math.ceil(plaintext / record) * (2 + TAG);
/** The most plaintext that fits in one relay message. */
export const MAX_MESSAGE_PLAINTEXT = Math.floor(MAX_RELAY_MESSAGE / (RECORD_PLAINTEXT + 2 + TAG)) * RECORD_PLAINTEXT;

/** Seals `plaintext` (at most `MAX_MESSAGE_PLAINTEXT`) into one relay message, calling `pause` between records. */
export async function sealMessage(
  cipher: CipherState,
  plaintext: Uint8Array,
  pause?: () => Promise<void> | void,
  record = RECORD_PLAINTEXT,
): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(sealedSize(plaintext.length, record));
  let at = 0;
  for (let from = 0; from < plaintext.length; from += record) {
    if (from && pause) await pause();
    const sealed = cipher.encrypt(plaintext.subarray(from, from + record));
    out[at] = sealed.length >> 8;
    out[at + 1] = sealed.length & 0xff;
    out.set(sealed, at + 2);
    at += 2 + sealed.length;
  }
  return out;
}

/** The ciphertexts of a relay message. Throws when the lengths do not add up. */
export function splitRecords(message: Uint8Array): Uint8Array[] {
  if (!message.length || message.length > MAX_RELAY_MESSAGE) throw new Error("A relay message has the wrong length");
  const records: Uint8Array[] = [];
  for (let at = 0; at < message.length; ) {
    const length = (message[at]! << 8) | (message[at + 1] ?? 0);
    if (at + 2 + length > message.length || length <= TAG) throw new Error("A record has the wrong length");
    records.push(message.subarray(at + 2, at + 2 + length));
    at += 2 + length;
  }
  return records;
}

/** Cuts a stream of plaintext pieces into frames; a frame may begin in one piece and end several later. */
export class FrameReader {
  private readonly head = new Uint8Array(HEADER);
  private headAt = 0;
  private body: Uint8Array | undefined;
  private bodyAt = 0;

  /** The frames that `plaintext` completes. Bodies may point into it. */
  *push(plaintext: Uint8Array): Generator<Frame> {
    let at = 0;
    while (at < plaintext.length) {
      if (this.headAt < HEADER) {
        const take = Math.min(HEADER - this.headAt, plaintext.length - at);
        this.head.set(plaintext.subarray(at, at + take), this.headAt);
        this.headAt += take;
        at += take;
        if (this.headAt < HEADER) return;
        this.check();
      }
      const length = this.length();
      let body: Uint8Array;
      if (!this.body && plaintext.length - at >= length) {
        body = plaintext.subarray(at, at + length);
        at += length;
      } else {
        this.body ??= new Uint8Array(length);
        const take = Math.min(length - this.bodyAt, plaintext.length - at);
        this.body.set(plaintext.subarray(at, at + take), this.bodyAt);
        this.bodyAt += take;
        at += take;
        if (this.bodyAt < length) return;
        body = this.body;
      }
      const frame = { type: this.head[0]!, stream: new DataView(this.head.buffer).getUint32(1), body };
      this.headAt = 0;
      this.body = undefined;
      this.bodyAt = 0;
      yield frame;
    }
  }

  private length(): number {
    return new DataView(this.head.buffer).getUint32(5);
  }

  private check() {
    const type = this.head[0]!;
    const max = type === FRAME.binary || type === FRAME.text ? MAX_SOCKET_MESSAGE : MAX_CONTROL;
    if (this.length() > max) throw new Error("A frame is too long");
  }
}
