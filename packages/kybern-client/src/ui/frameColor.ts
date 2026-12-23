// Colours, gradients and shadows of a `Frame`, read from the CSS an agent writes. Pure: text in, bounded numbers out. What
// cannot be read is null, and the caller leaves it out.

/** Red, green and blue 0-255, alpha 0-1. */
export type Rgba = readonly [number, number, number, number];

const NAMED: Record<string, string> = {
  black: "000", white: "fff", red: "f00", green: "008000", blue: "00f", lime: "0f0", yellow: "ff0", cyan: "0ff", aqua: "0ff", magenta: "f0f", fuchsia: "f0f",
  gray: "808080", grey: "808080", silver: "c0c0c0", lightgray: "d3d3d3", lightgrey: "d3d3d3", darkgray: "a9a9a9", darkgrey: "a9a9a9", dimgray: "696969", gainsboro: "dcdcdc", whitesmoke: "f5f5f5",
  maroon: "800000", olive: "808000", navy: "000080", teal: "008080", purple: "800080", orange: "ffa500", pink: "ffc0cb", hotpink: "ff69b4", brown: "a52a2a", gold: "ffd700", tomato: "ff6347", coral: "ff7f50",
  salmon: "fa8072", crimson: "dc143c", firebrick: "b22222", indigo: "4b0082", violet: "ee82ee", plum: "dda0dd", orchid: "da70d6", lavender: "e6e6fa", khaki: "f0e68c", beige: "f5f5dc", ivory: "fffff0", snow: "fffafa",
  tan: "d2b48c", wheat: "f5deb3", chocolate: "d2691e", sienna: "a0522d", skyblue: "87ceeb", steelblue: "4682b4", royalblue: "4169e1", dodgerblue: "1e90ff", slateblue: "6a5acd", slategray: "708090", midnightblue: "191970",
  turquoise: "40e0d0", seagreen: "2e8b57", forestgreen: "228b22", limegreen: "32cd32", mintcream: "f5fffa", aliceblue: "f0f8ff", ghostwhite: "f8f8ff", linen: "faf0e6", rebeccapurple: "663399",
};
const within = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const byte = (v: number) => Math.round(within(v, 0, 255));
/** `50%` of `full`, or the number itself. */
const part = (text: string, full: number) => (text.endsWith("%") ? (parseFloat(text) / 100) * full : parseFloat(text));

function hsl(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const k = (n + h / 30) % 12; return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
  return [f(0), f(8), f(4)];
}
function oklab(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const gamma = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055);
  return [gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), gamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}

export function readColor(value: unknown): Rgba | null {
  if (typeof value !== "string" || value.length > 120) return null;
  const text = value.trim().toLowerCase();
  if (text === "transparent") return [0, 0, 0, 0];
  const hex = text.startsWith("#") ? text.slice(1) : Object.prototype.hasOwnProperty.call(NAMED, text) ? NAMED[text]! : null;
  if (hex !== null) {
    if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex)) return null;
    const full = hex.length < 6 ? [...hex].map((c) => c + c).join("") : hex;
    const at = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return [at(0), at(2), at(4), full.length === 8 ? at(6) / 255 : 1];
  }
  const call = /^(rgb|hsl|oklch|oklab)a?\(([^()]*)\)$/.exec(text);
  if (!call) return null;
  const args = call[2]!.split(/[\s,/]+/).filter(Boolean);
  if (args.length < 3) return null;
  const alpha = args[3] === undefined ? 1 : part(args[3], 1);
  const n = (i: number, full: number) => part(args[i]!, full);
  const rgb = call[1] === "rgb" ? [n(0, 255), n(1, 255), n(2, 255)]
    : call[1] === "hsl" ? hsl(((parseFloat(args[0]!) % 360) + 360) % 360, within(parseFloat(args[1]!) / 100, 0, 1), within(parseFloat(args[2]!) / 100, 0, 1))
      : call[1] === "oklch" ? oklab(n(0, 1), n(1, 0.4) * Math.cos((parseFloat(args[2]!) * Math.PI) / 180), n(1, 0.4) * Math.sin((parseFloat(args[2]!) * Math.PI) / 180))
        : oklab(n(0, 1), n(1, 0.4), n(2, 0.4));
  return [...rgb, alpha].every(Number.isFinite) ? [byte(rgb[0]!), byte(rgb[1]!), byte(rgb[2]!), within(alpha, 0, 1)] : null;
}

const round = (v: number, by = 1000) => Math.round(v * by) / by;
/** The one spelling every renderer gets. */
export const colorText = ([r, g, b, a]: Rgba): string => `rgba(${byte(r)}, ${byte(g)}, ${byte(b)}, ${round(a)})`;
/** How light a colour looks, 0-1. */
export const lightness = ([r, g, b]: Rgba): number => (0.299 * r + 0.587 * g + 0.114 * b) / 255;

/** Splits on `by` outside brackets. */
export function splitTop(text: string, by: "," | " "): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (i === text.length || (depth <= 0 && (by === "," ? c === "," : /\s/.test(c!)))) {
      const piece = text.slice(from, i).trim();
      if (piece) out.push(piece);
      from = i + 1;
    }
  }
  return out;
}

export interface FrameStop { color: Rgba; /** 0-1 along the gradient. */ at: number }
/** One coat of paint over a box's fill. A length is canvas px, or a share of the box as `"30%"`. */
export type FrameLayer =
  | { kind: "linear"; /** CSS degrees: 0 up, 90 right. */ angle: number; stops: FrameStop[] }
  | { kind: "radial"; x: string | number; y: string | number; /** The radii; absent for CSS's own, out to the farthest corner. */ rx?: string | number; ry?: string | number; circle: boolean; stops: FrameStop[] };

export const MAX_STOPS = 8;
const SIDES: Record<string, number> = { top: 0, right: 90, bottom: 180, left: 270, "top right": 45, "right top": 45, "bottom right": 135, "right bottom": 135, "bottom left": 225, "left bottom": 225, "top left": 315, "left top": 315 };
const place = (word: string | undefined): string | number | null => {
  if (word === undefined || word === "center") return "50%";
  if (word === "left" || word === "top") return "0%";
  if (word === "right" || word === "bottom") return "100%";
  return length(word);
};
const length = (word: string): string | number | null => {
  const m = /^(-?\d*\.?\d+)(px|%)?$/.exec(word);
  if (!m) return null;
  const v = within(Number(m[1]), -4000, 4000);
  return m[2] === "%" ? `${v}%` : v;
};

function stopsOf(parts: readonly string[], size: number): FrameStop[] {
  const raw: { color: Rgba; at: number | null }[] = [];
  for (const text of parts.slice(0, 16)) {
    const words = splitTop(text, " ");
    const color = readColor(words[0]);
    if (!color) continue;
    const spots = words.slice(1, 3).map((w) => (w.endsWith("%") ? parseFloat(w) / 100 : parseFloat(w) / size)).filter(Number.isFinite);
    if (!spots.length) raw.push({ color, at: null });
    for (const at of spots) raw.push({ color, at });
  }
  const list = raw.slice(0, MAX_STOPS);
  if (list.length < 2) return [];
  list[0]!.at ??= 0;
  list[list.length - 1]!.at ??= 1;
  for (let i = 1; i < list.length; i++) {
    if (list[i]!.at === null) {
      let to = i;
      while (list[to]!.at === null) to++;
      const from = list[i - 1]!.at!;
      list[i]!.at = from + (list[to]!.at! - from) / (to - i + 1);
    }
    list[i]!.at = Math.max(list[i]!.at!, list[i - 1]!.at!);
  }
  // `transparent` is black with no alpha: it takes its neighbour's colour, as a browser's blending does.
  return list.map((stop, i) => {
    const near = stop.color[3] === 0 ? (list[i - 1] ?? list[i + 1])!.color : null;
    const other = near && near[3] === 0 ? list[i + 1]?.color ?? near : near;
    return { color: other ? [other[0], other[1], other[2], 0] : stop.color, at: round(within(stop.at!, 0, 1)) };
  });
}

/** `size`: what a stop written in px is a share of. */
export function readGradient(text: string, size = 300): FrameLayer | null {
  const m = /^(repeating-)?(linear|radial|conic)-gradient\((.*)\)$/s.exec(text.trim().toLowerCase());
  if (!m || text.length > 1000) return null;
  const parts = splitTop(m[3]!, ",");
  const head = parts[0] ?? "";
  if (m[2] === "conic") return null;
  if (m[2] === "linear") {
    let angle = 180, from = 0;
    const turn = /^(-?\d*\.?\d+)(deg|turn|rad)$/.exec(head);
    if (turn) { angle = Number(turn[1]) * (turn[2] === "turn" ? 360 : turn[2] === "rad" ? 180 / Math.PI : 1); from = 1; }
    else if (head.startsWith("to ")) { angle = SIDES[head.slice(3).trim()] ?? 180; from = 1; }
    const stops = stopsOf(parts.slice(from), size);
    return stops.length ? { kind: "linear", angle: round(((angle % 360) + 360) % 360), stops } : null;
  }
  const own = readColor(splitTop(head, " ")[0]) !== null;
  const [shape = "", at = ""] = own ? ["", ""] : head.split(/(?:^|\s)at\s/);
  const spot = at.trim().split(/\s+/).filter(Boolean);
  const radii = shape.split(/\s+/).map(length).filter((v): v is string | number => v !== null);
  const stops = stopsOf(parts.slice(own ? 0 : 1), typeof radii[0] === "number" ? radii[0] : size);
  if (!stops.length) return null;
  const vertical = spot[0] === "top" || spot[0] === "bottom";
  return {
    kind: "radial", x: place(vertical ? spot[1] : spot[0]) ?? "50%", y: place(vertical ? spot[0] : spot[1]) ?? "50%", circle: shape.includes("circle") || radii.length === 1,
    ...(radii.length ? { rx: radii[0]!, ry: radii[1] ?? radii[0]! } : {}), stops,
  };
}

export interface FrameShadow { x: number; y: number; blur: number; spread: number; color: string; inset?: boolean }
/** At most this many, and none so soft or so far that it costs more than the box it belongs to. */
export const MAX_SHADOWS = 4;
export function readShadows(value: unknown): FrameShadow[] {
  if (typeof value !== "string" || value.length > 600) return [];
  return splitTop(value, ",").slice(0, MAX_SHADOWS).flatMap((text) => {
    const words = splitTop(text, " ");
    const color = words.map(readColor).find((c) => c !== null) ?? ([0, 0, 0, 0.25] as const);
    const n = words.map((w) => (/^-?\d*\.?\d+(px)?$/.test(w) ? parseFloat(w) : NaN)).filter(Number.isFinite);
    if (n.length < 2 || color[3] === 0) return [];
    return [{ x: within(n[0]!, -200, 200), y: within(n[1]!, -200, 200), blur: within(n[2] ?? 0, 0, 120), spread: within(n[3] ?? 0, -100, 100), color: colorText(color), ...(words.includes("inset") ? { inset: true } : {}) }];
  });
}
