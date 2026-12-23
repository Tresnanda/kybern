// A QR code's modules from a text (ISO/IEC 18004): byte mode, error correction M, the smallest of versions 1 to 40 that holds
// it, the mask with the lowest penalty. Pure, so both apps draw the same code. The text may be a secret (a sign-in link):
// nothing here keeps it, logs it or throws it.

/** Error correction words per block, and blocks, at level M, by version (from 1). */
const ECC_WORDS = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
/** The quiet zone every side needs, in modules. */
export const UI_QR_QUIET = 4;

export interface UiQr {
  /** Modules a side, without the quiet zone. */
  size: number;
  version: number;
  mask: number;
  /** Row by row, 1 for a dark module. */
  modules: Uint8Array;
}

/** Bits left for data and error correction once the fixed patterns are drawn. */
function rawBits(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return bits;
}
const dataWords = (version: number) => Math.floor(rawBits(version) / 8) - ECC_WORDS[version - 1]! * BLOCKS[version - 1]!;

function utf8(text: string): number[] {
  const out: number[] = [];
  for (const char of text) {
    let c = char.codePointAt(0)!;
    // Half of a surrogate pair is no character.
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

/** A product in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function times(a: number, b: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) z = ((z << 1) ^ ((z >>> 7) * 0x11d) ^ (((b >>> i) & 1) * a)) & 0xff;
  return z;
}
function divisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) out[j] = times(out[j]!, root) ^ (out[j + 1] ?? 0);
    root = times(root, 2);
  }
  return out;
}
function remainder(data: readonly number[], by: readonly number[]): number[] {
  const out = by.map(() => 0);
  for (const word of data) {
    const factor = word ^ out.shift()!;
    out.push(0);
    if (factor) for (let i = 0; i < by.length; i++) out[i] = out[i]! ^ times(by[i]!, factor);
  }
  return out;
}

/** The data with its length and padding, split into blocks, each with its error correction, interleaved. */
function codewords(bytes: readonly number[], version: number): number[] {
  const room = dataWords(version);
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, room * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((sum, bit) => (sum << 1) | bit, 0));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);

  const count = BLOCKS[version - 1]!, ecc = ECC_WORDS[version - 1]!, by = divisor(ecc);
  const total = Math.floor(rawBits(version) / 8), short = count - (total % count), length = Math.floor(total / count) - ecc;
  const blocks: { data: number[]; ecc: number[] }[] = [];
  for (let i = 0, at = 0; i < count; i++) {
    const part = data.slice(at, (at += length + (i < short ? 0 : 1)));
    blocks.push({ data: part, ecc: remainder(part, by) });
  }
  const out: number[] = [];
  for (let i = 0; i <= length; i++) for (const block of blocks) if (i < block.data.length) out.push(block.data[i]!);
  for (let i = 0; i < ecc; i++) for (const block of blocks) out.push(block.ecc[i]!);
  return out;
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Where the alignment patterns stand, along either side. */
function alignments(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const out = [6];
  for (let at = size - 7; out.length < count; at -= step) out.splice(1, 0, at);
  return out;
}

/** The standard's four penalties: long runs, 2 × 2 blocks, patterns like a finder's, and too much of one colour. */
function penalty(m: Uint8Array, size: number): number {
  let sum = 0, dark = 0;
  const lines = (at: (line: number, i: number) => number) => {
    for (let line = 0; line < size; line++) {
      // Run lengths, newest first; the quiet zone counts as light on either end.
      const runs = [0, 0, 0, 0, 0, 0, 0];
      let color = 0, length = 0;
      const push = (n: number) => {
        runs.pop();
        runs.unshift(runs[0] === 0 && runs.every((r) => r === 0) ? n + size : n);
      };
      const finders = () => {
        const n = runs[1]!;
        const core = n > 0 && runs[2] === n && runs[3] === n * 3 && runs[4] === n && runs[5] === n;
        return (core && runs[0]! >= n * 4 && runs[6]! >= n ? 1 : 0) + (core && runs[6]! >= n * 4 && runs[0]! >= n ? 1 : 0);
      };
      for (let i = 0; i < size; i++) {
        const c = at(line, i);
        if (c === color) {
          length++;
          if (length === 5) sum += 3;
          else if (length > 5) sum++;
        } else {
          push(length);
          if (!color) sum += finders() * 40;
          color = c;
          length = 1;
        }
      }
      if (color) {
        push(length);
        length = 0;
      }
      push(length + size);
      sum += finders() * 40;
    }
  };
  lines((y, x) => m[y * size + x]!);
  lines((x, y) => m[y * size + x]!);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = m[y * size + x]!;
      dark += c;
      if (x && y && c === m[y * size + x - 1] && c === m[(y - 1) * size + x] && c === m[(y - 1) * size + x - 1]) sum += 3;
    }
  }
  return sum + (Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1) * 10;
}

/** The code for `text`, or null when there is nothing to encode or more than a code can hold (2,331 bytes). */
export function uiQr(text: string): UiQr | null {
  // A code holds three bytes a character at most, so what cannot fit is not even read.
  if (!text || text.length > 2331) return null;
  const bytes = utf8(text);
  let version = 1;
  while (version <= 40 && bytes.length * 8 + 4 + (version < 10 ? 8 : 16) > dataWords(version) * 8) version++;
  if (version > 40) return null;

  const size = version * 4 + 17;
  const modules = new Uint8Array(size * size), fixed = new Uint8Array(size * size);
  const set = (x: number, y: number, dark: boolean | number) => {
    modules[y * size + x] = dark ? 1 : 0;
    fixed[y * size + x] = 1;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy, ring = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const align = alignments(version, size), last = align.length - 1;
  align.forEach((cx, i) => align.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const info = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, (info >>> i) & 1);
      set(b, a, (info >>> i) & 1);
    }
  }
  const format = (mask: number) => {
    // Level M is 00.
    let rest = mask;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const info = ((mask << 10) | rest) ^ 0x5412, bit = (i: number) => (info >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, 1);
  };
  format(0);

  const words = codewords(bytes, version);
  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (fixed[y * size + x] || at >= words.length * 8) continue;
        modules[y * size + x] = (words[at >>> 3]! >>> (7 - (at & 7))) & 1;
        at++;
      }
    }
  }

  const flip = (mask: number) => {
    const on = MASKS[mask]!;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y * size + x] && on(x, y)) modules[y * size + x]! ^= 1;
  };
  let mask = 0, least = Infinity;
  for (let i = 0; i < 8; i++) {
    flip(i);
    format(i);
    const cost = penalty(modules, size);
    if (cost < least) {
      least = cost;
      mask = i;
    }
    flip(i);
  }
  flip(mask);
  format(mask);
  return { size, version, mask, modules };
}

/** The dark modules as SVG path data, one unit a module, the quiet zone included (a box of `size + 8`). Neighbours in a row are one shape. */
export function uiQrPath({ size, modules }: UiQr): string {
  let path = "";
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y * size + x]) continue;
      const from = x;
      while (x + 1 < size && modules[y * size + x + 1]) x++;
      path += `M${from + UI_QR_QUIET} ${y + UI_QR_QUIET}h${x - from + 1}v1h${from - x - 1}z`;
    }
  }
  return path;
}

/** How large to draw it, quiet zone included: whole points a module, so its edges are sharp. As near `want` as the room allows. */
export function uiQrSide({ size }: UiQr, want: number, room: number): number {
  const across = size + UI_QR_QUIET * 2;
  // Many modules need more than `want`: under 3 points each, a phone's camera has to come close.
  const module = Math.max(3, Math.round(want / across));
  const side = across * module;
  return side <= room ? side : across * Math.max(1, Math.floor(room / across));
}

/** What a reader hears and what an error may say: the label, never the value, which may be a secret. */
export const uiQrName = (value: string, label?: string): string => (label && !label.includes(value) ? `QR code: ${label}` : "QR code");
/** The word for copying it. */
export const uiQrCopy = (value: string): string => (/^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:)\S+$/i.test(value) ? "Copy link" : "Copy text");
