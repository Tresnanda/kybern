// Bytes as the contract writes them (docs/design/connect.md): standard base64 for keys, base64url in headers and
// links, hex in fixtures, big-endian numbers. Strict: text that is not exactly one of these is refused.

const STANDARD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const utf8 = (text: string): Uint8Array => encoder.encode(text);
/** Throws on bytes that are not UTF-8. */
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Parts joined with NUL bytes, as the signed messages are. */
export function nulJoined(...parts: readonly (string | Uint8Array)[]): Uint8Array {
  const out: Uint8Array[] = [];
  parts.forEach((part, index) => {
    if (index) out.push(new Uint8Array(1));
    out.push(typeof part === "string" ? utf8(part) : part);
  });
  return concat(...out);
}

function encode(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = "";
  for (let at = 0; at < bytes.length; at += 3) {
    const left = bytes.length - at;
    const n = (bytes[at]! << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
    out += alphabet[(n >> 18) & 63]! + alphabet[(n >> 12) & 63]!;
    if (left > 1) out += alphabet[(n >> 6) & 63]!;
    else if (pad) out += "=";
    if (left > 2) out += alphabet[n & 63]!;
    else if (pad) out += "=";
  }
  return out;
}

function decode(text: string, alphabet: string): Uint8Array | undefined {
  if (text.length % 4 === 1) return undefined;
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const char of text) {
    const index = alphabet.indexOf(char);
    if (index < 0) return undefined;
    value = ((value << 6) | index) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >> bits) & 0xff;
    }
  }
  // Leftover bits must be zero, so one value has one spelling.
  return value & ((1 << bits) - 1) ? undefined : out;
}

export const toBase64 = (bytes: Uint8Array): string => encode(bytes, STANDARD, true);
export const toBase64Url = (bytes: Uint8Array): string => encode(bytes, URL_SAFE, false);
export const fromBase64Url = (text: string): Uint8Array | undefined => decode(text, URL_SAFE);
export function fromBase64(text: string): Uint8Array | undefined {
  if (text.length % 4) return undefined;
  return decode(text.replace(/={1,2}$/, ""), STANDARD);
}
/** A 32-byte key in standard base64, or undefined. */
export function keyFromBase64(text: unknown): Uint8Array | undefined {
  const key = typeof text === "string" ? fromBase64(text) : undefined;
  return key?.length === 32 ? key : undefined;
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}
export function fromHex(text: string): Uint8Array {
  if (text.length % 2 || /[^0-9a-f]/.test(text)) throw new Error("Not lower-case hex");
  const out = new Uint8Array(text.length / 2);
  for (let at = 0; at < out.length; at++) out[at] = parseInt(text.slice(at * 2, at * 2 + 2), 16);
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let at = 0; at < a.length; at++) diff |= a[at]! ^ b[at]!;
  return diff === 0;
}
