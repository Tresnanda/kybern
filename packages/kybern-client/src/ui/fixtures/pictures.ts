// Small made-up screenshots for the galleries, drawn here so no picture has to be stored: flat rectangles that read as an app's
// window or a phone's screen. A block names them by path (`ui-fixtures/…`); each development gallery maps the path to its bytes.
type Rect = readonly [x: number, y: number, width: number, height: number, color: number];
const BG = 0, SURFACE = 1, LINE = 2, INK = 3, MUTED = 4, ACCENT = 5, SOFT = 6;
const LIGHT = [0xf6f6f4, 0xffffff, 0xe3e3e0, 0x262624, 0xa8a8a2, 0x257de0, 0xd6e6fa];
const DARK = [0x161616, 0x232323, 0x343434, 0xededed, 0x7a7a7a, 0x4a9bf0, 0x1f3450];

function crc(bytes: Uint8Array): number {
  let c = ~0;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function chunk(type: string, data: readonly number[]): number[] {
  const body = [...[...type].map((c) => c.charCodeAt(0)), ...data];
  return [...u32(data.length), ...body, ...u32(crc(Uint8Array.from(body)))];
}
/** An indexed PNG, 4 bits a pixel, its data stored as it is: nothing here has to compress. */
function png(width: number, height: number, palette: readonly number[], rects: readonly Rect[]): Uint8Array {
  const pixels = new Uint8Array(width * height);
  for (const [x, y, w, h, color] of rects) for (let row = Math.max(0, y); row < Math.min(height, y + h); row++) pixels.fill(color, row * width + Math.max(0, x), row * width + Math.max(0, Math.min(width, x + w)));
  const raw: number[] = [];
  let a = 1, b = 0;
  const put = (byte: number) => {
    raw.push(byte);
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  };
  for (let y = 0; y < height; y++) {
    put(0);
    for (let x = 0; x < width; x += 2) put((pixels[y * width + x]! << 4) | (x + 1 < width ? pixels[y * width + x + 1]! : 0));
  }
  const data = [0x78, 1];
  for (let at = 0; at < raw.length; at += 65535) {
    const n = Math.min(65535, raw.length - at);
    data.push(at + n >= raw.length ? 1 : 0, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255);
    for (let i = at; i < at + n; i++) data.push(raw[i]!);
  }
  data.push(...u32(((b << 16) | a) >>> 0));
  return Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, ...chunk("IHDR", [...u32(width), ...u32(height), 4, 3, 0, 0, 0]), ...chunk("PLTE", palette.flatMap((c) => u32(c).slice(1))), ...chunk("IDAT", data), ...chunk("IEND", [])]);
}

/** A window with a sidebar and rows; `after` groups the rows on cards and gives the main action a colour. */
function desktop(height: number, after: boolean): Rect[] {
  const out: Rect[] = [[0, 0, 480, height, BG], [0, 0, 104, height, after ? SURFACE : LINE], [12, 14, 48, 6, INK]];
  for (let i = 0; i < 6; i++) out.push([12, 36 + i * 18, 40 + ((i * 17) % 34), 5, i === 1 ? ACCENT : MUTED]);
  out.push([124, 16, 90, 9, INK], [after ? 408 : 124, after ? 14 : 34, 52, 14, after ? ACCENT : MUTED]);
  for (let i = 0; 58 + i * 40 + 32 < height; i++) {
    const y = 58 + i * 40;
    if (after) out.push([124, y, 336, 32, SURFACE], [134, y + 9, 14, 14, SOFT]);
    else out.push([124, y + 32, 336, 1, LINE]);
    out.push([after ? 158 : 124, y + 9, 70 + ((i * 29) % 60), 5, INK], [after ? 158 : 124, y + 19, 110 + ((i * 41) % 70), 4, MUTED]);
  }
  return out;
}
/** A phone's screen: a title, cards, a bar at the bottom. */
function phone(height: number, seed: number): Rect[] {
  const out: Rect[] = [[0, 0, 180, height, BG], [14, 26, 60 + ((seed * 23) % 50), 9, INK]];
  for (let i = 0; 50 + i * 62 + 54 < height - 30; i++) {
    const y = 50 + i * 62;
    out.push([12, y, 156, 54, SURFACE], [22, y + 11, 18, 18, (i + seed) % 3 === 0 ? ACCENT : SOFT], [50, y + 12, 50 + (((i + seed) * 31) % 50), 5, INK], [50, y + 24, 80, 4, MUTED], [22, y + 40, 130, 3, LINE]);
  }
  out.push([0, height - 28, 180, 28, SURFACE]);
  for (let i = 0; i < 4; i++) out.push([20 + i * 40, height - 19, 12, 8, i === seed % 4 ? ACCENT : MUTED]);
  return out;
}

const DRAWN: Readonly<Record<string, () => Uint8Array>> = {
  "ui-fixtures/settings-before.png": () => png(480, 300, LIGHT, desktop(300, false)),
  "ui-fixtures/settings-after.png": () => png(480, 344, LIGHT, desktop(344, true)),
  "ui-fixtures/settings-dark.png": () => png(480, 300, DARK, desktop(300, true)),
  "ui-fixtures/phone-1.png": () => png(180, 390, LIGHT, phone(390, 1)),
  "ui-fixtures/phone-2.png": () => png(180, 390, LIGHT, phone(390, 2)),
  "ui-fixtures/phone-3.png": () => png(180, 390, DARK, phone(390, 3)),
  "ui-fixtures/phone-long.png": () => png(180, 700, LIGHT, phone(700, 5)),
};
/** The PNG behind a fixture's path, or null for a file that is not there. */
export const uiFixturePicture = (src: string): Uint8Array | null => (Object.prototype.hasOwnProperty.call(DRAWN, src) ? DRAWN[src]!() : null);
