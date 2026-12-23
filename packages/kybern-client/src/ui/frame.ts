// `Frame`: a canvas on which an agent draws a mockup with its own colours and sizes. Everything an agent writes as `style`
// is read here, once, into a small checked `FrameStyle` that both apps draw; what cannot be drawn is left out, never an error.
//
//   what the agent wrote            `frameElement` (frameParts.ts)    `frameStyle`
//   <div style={{ … }}>       ──►   FrameBox, its raw `style`   ──►   { box, fill, layers, shadows, ink, … }  bounded, in canvas px
//
// Block code is untrusted: every length, count, shadow and blur is clamped, a style names no address, and the renderer clips the
// whole tree to the canvas. Lengths are canvas px; a renderer multiplies them by its scale (`scaleBox`), so a canvas is the
// same picture at every width.
import { colorText, lightness, readColor, readGradient, readShadows, splitTop, type FrameLayer, type FrameShadow, type Rgba } from "./frameColor.ts";

export type { FrameLayer, FrameShadow, FrameStop } from "./frameColor.ts";

/** A share of the parent, `"50%"`, or canvas px. */
export type FrameLength = number | string;
export type FrameTrack = { fr: number } | { px: number } | { auto: true };
export type FrameFamily = "sans" | "mono" | "serif";

/** How text looks. It is handed down from box to box, as in CSS. */
export interface FrameInk {
  /** Absent until a style names one: then it is what reads on the nearest fill (`auto`). */
  color: string;
  auto: boolean;
  size: number;
  weight: number;
  family: FrameFamily;
  /** The line's height: a multiple of `size`, or canvas px. */
  line: { by: number } | { px: number } | null;
  align: "left" | "center" | "right";
  /** Letter spacing in canvas px. */
  spacing: number;
  letters?: "upper" | "lower" | "title";
  line_through?: boolean;
  underline?: boolean;
  italic: boolean;
  nowrap: boolean;
}

export interface FrameStyle {
  /** Flexbox and box keys that React Native and GPUIX spell alike; lengths in canvas px or `"50%"`. */
  box: Readonly<Record<string, number | string>>;
  /** Children stand side by side. */
  row: boolean;
  /** `display: flex` or `grid` was written, so children shrink and stretch as CSS says. */
  flex: boolean;
  fill?: string;
  /** Gradients over the fill, the bottom one first. */
  layers: readonly FrameLayer[];
  /** The one on top last, as a renderer paints them. */
  shadows: readonly FrameShadow[];
  /** Shadows with no blur and no offset: lines around the box, `from` to `to` px off its edge, the innermost first. */
  rings: readonly { from: number; to: number; color: string }[];
  /** Frosted glass: what is under the box, blurred. */
  backdrop?: { blur: number; saturation: number };
  outline?: { width: number; color: string; offset: number };
  ink?: Partial<FrameInk> & { sizeBy?: number; spacingBy?: number };
  /** `grid-template-columns`; `fill` is the narrowest column of an `auto-fill` grid. */
  columns?: { tracks: readonly FrameTrack[]; fill?: number };
  /** Columns a grid's child takes; `Infinity` for all. */
  span?: number;
  /** Margins that take the room left over. */
  push?: { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean };
  /** An absolute box placed by shares of its parent. */
  place?: { left?: string; right?: string; top?: string; bottom?: string; middleX?: boolean; middleY?: boolean };
  /** `transform`: painted after layout. Only words and icons turn. */
  move?: { x: number; y: number; scale: number; rotate: number };
  z?: number;
  clamp?: number;
  ellipsis?: boolean;
  fit?: "cover" | "contain";
}

/** The canvas: phone and window sizes, and the most of anything one may ask for. */
export const FRAME = {
  phone: { width: 390, height: 844, radius: 47 },
  window: { width: 1100, height: 700, radius: 12 },
  bare: { width: 640, radius: 12 },
  least: 40,
  most: 2400,
  tallest: 4000,
  length: 4000,
  /** Boxes with frosted glass and pictures made from `svg`, in one block. */
  blurs: 8,
  pictures: 200,
  keys: 60,
} as const;

const within = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const LEN: number = FRAME.length;

/** Canvas px, or `"50%"`. `em`: what one em is. A viewport unit is a share of the canvas, near enough. */
function readLength(value: unknown, em = 16): FrameLength | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? within(value, -LEN, LEN) : undefined;
  if (typeof value !== "string") return undefined;
  const m = /^(-?\d*\.?\d+)(px|r?em|%|pt|[dsl]?v[wh])?$/.exec(value.trim());
  if (!m) return undefined;
  const v = Number(m[1]);
  switch (m[2]) {
    case "%": case "vh": case "vw": case "dvh": case "svh": case "lvh": case "dvw": return `${within(v, -400, 400)}%`;
    case "em": case "rem": return within(v * em, -LEN, LEN);
    default: return within(v, -LEN, LEN);
  }
}
const px = (value: unknown, low: number = -LEN, high: number = LEN): number | undefined => { const v = readLength(value); return typeof v === "number" ? within(v, low, high) : undefined; };
const number = (value: unknown): number | undefined => { const v = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN; return Number.isFinite(v) ? v : undefined; };
const word = (value: unknown): string => (typeof value === "string" ? value.trim().toLowerCase() : "");

/** `8px 12px` as top, right, bottom, left. */
function sides(value: unknown): unknown[] {
  const list = typeof value === "string" ? splitTop(value, " ") : [value];
  const [t, r = t, b = t, l = r] = list;
  return [t, r, b, l];
}
const SIDE = ["Top", "Right", "Bottom", "Left"] as const;
const CORNER = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"] as const;

const ALIGN: Record<string, string> = { start: "flex-start", "flex-start": "flex-start", left: "flex-start", top: "flex-start", center: "center", end: "flex-end", "flex-end": "flex-end", right: "flex-end", bottom: "flex-end", stretch: "stretch", baseline: "baseline", "first baseline": "baseline" };
const JUSTIFY: Record<string, string> = { ...ALIGN, between: "space-between", "space-between": "space-between", "space-around": "space-around", "space-evenly": "space-evenly" };
const WEIGHT: Record<string, number> = { normal: 400, regular: 400, bold: 700, bolder: 700, lighter: 300, medium: 500, semibold: 600 };

/** CSS's other names for the same thing. */
const ALIAS: Record<string, string> = {
  backgroundImage: "background", marginInline: "marginHorizontal", marginBlock: "marginVertical", paddingInline: "paddingHorizontal", paddingBlock: "paddingVertical",
  insetInlineStart: "left", insetInlineEnd: "right", insetBlockStart: "top", insetBlockEnd: "bottom", marginInlineStart: "marginLeft", marginInlineEnd: "marginRight", paddingInlineStart: "paddingLeft", paddingInlineEnd: "paddingRight",
  WebkitBackdropFilter: "backdropFilter", textDecorationLine: "textDecoration", gridGap: "gap", placeItems: "place", placeContent: "place", WebkitLineClamp: "lineClamp", numberOfLines: "lineClamp", WebkitBackgroundClip: "backgroundClip",
};

const LENGTHS = new Set(["width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight"]);
const EMPTY: FrameStyle = Object.freeze({ box: Object.freeze({}), row: false, flex: false, layers: [], shadows: [], rings: [] });

function readTracks(value: unknown): FrameStyle["columns"] {
  if (typeof value === "number") return { tracks: Array.from({ length: within(Math.round(value), 1, 24) }, () => ({ fr: 1 })) };
  if (typeof value !== "string" || value.length > 300) return undefined;
  const one = (text: string): FrameTrack => {
    const m = /^minmax\((.*),(.*)\)$/.exec(text);
    const t = (m ? m[2]! : text).trim();
    const fr = /^(\d*\.?\d+)fr$/.exec(t);
    if (fr) return { fr: within(Number(fr[1]), 0, 100) };
    const len = readLength(t);
    return typeof len === "number" ? { px: Math.max(0, len) } : typeof len === "string" ? { fr: Math.max(0, parseFloat(len)) } : { auto: true };
  };
  const tracks: FrameTrack[] = [];
  for (const text of splitTop(value.toLowerCase(), " ")) {
    const m = /^repeat\(\s*([\w-]+)\s*,(.*)\)$/.exec(text);
    if (!m) { tracks.push(one(text)); continue; }
    const inner = splitTop(m[2]!, " ");
    const times = Number(m[1]);
    if (!Number.isInteger(times)) {
      const least = /minmax\(\s*(\d*\.?\d+)px/.exec(m[2]!);
      return { tracks: [{ fr: 1 }], fill: within(Number(least?.[1] ?? 160), 24, LEN) };
    }
    for (let i = 0; i < within(times, 1, 24); i++) for (const t of inner) if (tracks.length < 24) tracks.push(one(t));
  }
  return tracks.length ? { tracks: tracks.slice(0, 24) } : undefined;
}

function readBorder(value: unknown): { width: number; color?: string; dashed: boolean } | null {
  if (typeof value === "number") return { width: within(value, 0, 40), dashed: false };
  if (typeof value !== "string" || value.length > 160) return null;
  const words = splitTop(value, " ");
  if (words.includes("none") || words[0] === "0") return { width: 0, dashed: false };
  const color = words.map(readColor).find((c) => c !== null);
  return { width: words.map((w) => px(w, 0, 40)).find((v) => v !== undefined) ?? 1, ...(color ? { color: colorText(color) } : {}), dashed: words.includes("dashed") || words.includes("dotted") };
}

const family = (value: unknown): FrameFamily => {
  const text = word(value);
  if (/mono|menlo|courier|consol|\bcode\b/.test(text)) return "mono";
  return /georgia|times|garamond|playfair|new york|merriweather|\blora\b|fraunces|instrument serif|(^|[^-])\bserif/.test(text) && !/^[^,]*sans/.test(text) ? "serif" : "sans";
};

function parse(raw: Readonly<Record<string, unknown>>): FrameStyle {
  const box: Record<string, number | string> = {};
  const ink: NonNullable<FrameStyle["ink"]> = {};
  const push: NonNullable<FrameStyle["push"]> = {};
  const place: NonNullable<FrameStyle["place"]> = {};
  const out: { -readonly [K in keyof FrameStyle]: FrameStyle[K] } = { box, row: false, flex: false, layers: [], shadows: [], rings: [] };
  let direction = "", display = "", color: Rgba | null = null, clipText = false, blurred = 0, paint: string[] = [], shiftX = 0, shiftY = 0;
  const border = (at: readonly string[], value: unknown) => {
    const b = readBorder(value);
    if (!b) return;
    for (const side of at) box[`border${side}Width`] = b.width;
    if (b.color && (b.width > 0 || !box.borderColor)) box.borderColor = b.color;
    if (b.dashed) box.borderStyle = "dashed";
  };
  const spread = (name: "padding" | "margin", at: readonly string[], values: unknown[]) => at.forEach((side, i) => {
    if (name === "margin" && word(values[i]) === "auto") { push[side.toLowerCase() as "left"] = true; return; }
    const v = readLength(values[i]);
    // A share of the width as padding is rare and no renderer has it: near enough of a phone's.
    const n = typeof v === "string" ? parseFloat(v) * 3.9 : v;
    if (n !== undefined) box[`${name}${side}`] = name === "padding" ? within(n, 0, 1000) : within(n, -1000, 1000);
  });

  let left = FRAME.keys as number;
  for (const written of Object.keys(raw)) {
    if (left-- <= 0) break;
    const value = raw[written];
    if (value === null || value === undefined || (typeof value !== "string" && typeof value !== "number") || (typeof value === "string" && value.length > 2000)) continue;
    const key = ALIAS[written] ?? written;
    if (LENGTHS.has(key)) { const v = readLength(value); if (v !== undefined) box[key] = typeof v === "number" ? Math.max(0, v) : v; continue; }
    switch (key) {
      case "display": display = word(value); break;
      case "flexDirection": direction = word(value); break;
      case "flexWrap": if (word(value) === "wrap") box.flexWrap = "wrap"; break;
      case "flex": {
        const words = typeof value === "string" ? value.trim().split(/\s+/) : [String(value)];
        if (words[0] === "none") { box.flexGrow = 0; box.flexShrink = 0; break; }
        const grow = number(words[0]);
        if (grow === undefined) break;
        box.flexGrow = within(grow, 0, 1000);
        box.flexShrink = within(number(words[1]) ?? 1, 0, 1000);
        const basis = readLength(words[2] ?? (words.length < 3 && grow > 0 ? 0 : undefined));
        // GPUIX takes a basis in px only; a share is a width.
        if (typeof basis === "number") box.flexBasis = Math.max(0, basis);
        else if (basis !== undefined && words[2]) box.width = basis;
        break;
      }
      case "flexGrow": case "flexShrink": { const v = number(value); if (v !== undefined) box[key] = within(v, 0, 1000); break; }
      case "flexBasis": { const v = readLength(value); if (typeof v === "number") box.flexBasis = Math.max(0, v); else if (v !== undefined) box.width = v; break; }
      case "alignItems": case "alignSelf": { const v = ALIGN[word(value)]; if (v) box[key] = v; break; }
      case "justifySelf": { const v = ALIGN[word(value)]; if (v) box.alignSelf = v; break; }
      case "justifyContent": { const v = JUSTIFY[word(value)]; if (v) box.justifyContent = v; break; }
      case "place": { const [a, j = a] = word(value).split(/\s+/); if (ALIGN[a!]) box.alignItems = ALIGN[a!]!; if (JUSTIFY[j!]) box.justifyContent = JUSTIFY[j!]!; break; }
      case "gap": { const [r, c = r] = splitTop(String(value), " ").map((v) => px(v, 0, 1000)); if (r !== undefined) { box.rowGap = r; box.columnGap = c ?? r; } break; }
      case "rowGap": case "columnGap": { const v = px(value, 0, 1000); if (v !== undefined) box[key] = v; break; }
      case "gridTemplateColumns": out.columns = readTracks(value); break;
      case "gridColumn": { const span = /span\s+(\d+)/.exec(String(value)), range = /^(\d+)\s*\/\s*(-?\d+)$/.exec(String(value).trim()); out.span = span ? Math.max(1, Number(span[1])) : range ? (Number(range[2]) < 0 ? Infinity : Math.max(1, Number(range[2]) - Number(range[1]))) : 1; break; }
      case "padding": spread("padding", SIDE, sides(value)); break;
      case "margin": spread("margin", SIDE, sides(value)); break;
      case "paddingTop": case "paddingRight": case "paddingBottom": case "paddingLeft": spread("padding", [key.slice(7)], [value]); break;
      case "marginTop": case "marginRight": case "marginBottom": case "marginLeft": spread("margin", [key.slice(6)], [value]); break;
      case "paddingHorizontal": case "marginHorizontal": { const [a, b = a] = splitTop(String(value), " "); spread(key.slice(0, -10) as "padding", ["Left", "Right"], [a, b]); break; }
      case "paddingVertical": case "marginVertical": { const [a, b = a] = splitTop(String(value), " "); spread(key.slice(0, -8) as "padding", ["Top", "Bottom"], [a, b]); break; }
      case "position": { const v = word(value); if (v === "absolute" || v === "fixed") box.position = "absolute"; else if (v === "relative" || v === "sticky") box.position = "relative"; break; }
      case "inset": sides(value).forEach((v, i) => { const side = SIDE[i]!.toLowerCase() as "top", at = readLength(v); if (typeof at === "string") place[side] = at; else if (at !== undefined) box[side] = at; }); break;
      case "top": case "right": case "bottom": case "left": { const v = readLength(value); if (typeof v === "string") place[key] = v; else if (v !== undefined) box[key] = v; break; }
      case "aspectRatio": { const [w, h = 1] = String(value).split("/").map(Number); if (w! > 0 && h > 0) box.aspectRatio = within(w! / h, 0.01, 100); break; }
      case "overflow": case "overflowX": case "overflowY": {
        const v = word(value);
        if (v === "hidden" || v === "clip") box.overflow ??= "hidden";
        else if (v === "auto" || v === "scroll") { if (key === "overflow") box.overflow = "scroll"; else box[key] = "scroll"; }
        break;
      }
      case "zIndex": out.z = within(number(value) ?? 0, -99, 99); break;
      case "opacity": { const v = number(value); if (v !== undefined) box.opacity = within(v, 0, 1); break; }
      case "visibility": if (word(value) === "hidden") box.opacity = 0; break;

      case "background": case "backgroundColor": {
        const parts = splitTop(String(value), ",");
        if (key === "background" && written === "background") { color = null; }
        for (const part of parts.slice(0, 6)) {
          if (/gradient\(/.test(part)) paint.push(part);
          else color = splitTop(part, " ").map(readColor).find((c) => c !== null) ?? color;
        }
        break;
      }
      case "backgroundClip": clipText = word(value) === "text"; break;
      case "boxShadow": {
        const all = readShadows(value), ring = (x: FrameShadow) => !x.inset && !x.blur && !x.x && !x.y && x.spread > 0;
        out.shadows = all.filter((x) => !ring(x)).reverse();
        // The first of CSS's shadows is on top, so a wider ring shows only past the ones before it.
        let from = 0;
        out.rings = all.filter(ring).flatMap(({ spread: to, color }) => { const at = from; from = Math.max(from, to); return to > at ? [{ from: at, to, color }] : []; });
        break;
      }
      case "backdropFilter": {
        const blur = /blur\(\s*(\d*\.?\d+)/.exec(String(value)), saturate = /saturate\(\s*(\d*\.?\d+)(%?)/.exec(String(value));
        if (blur) out.backdrop = { blur: within(Number(blur[1]), 0, 40), saturation: saturate ? within(Number(saturate[1]) / (saturate[2] ? 100 : 1), 0, 3) : 1 };
        break;
      }
      case "filter": blurred = within(Number(/blur\(\s*(\d*\.?\d+)/.exec(String(value))?.[1] ?? 0), 0, 100); break;
      case "transform": {
        for (const [, name, inside] of String(value).matchAll(/([a-zA-Z]+)\(([^)]*)\)/g)) {
          const args = inside!.split(",").map((a) => a.trim());
          const move = (axis: "x" | "y", text: string | undefined) => {
            const v = readLength(text);
            if (typeof v === "number") { if (axis === "x") shiftX += v; else shiftY += v; }
            else if (v === "-50%") place[axis === "x" ? "middleX" : "middleY"] = true;
          };
          const at = (out.move ??= { x: 0, y: 0, scale: 1, rotate: 0 });
          if (name === "translate") { move("x", args[0]); move("y", args[1]); }
          else if (name === "translateX") move("x", args[0]);
          else if (name === "translateY") move("y", args[0]);
          else if (name === "scale") at.scale = within(number(args[0]) ?? 1, 0.05, 5);
          else if (name === "rotate") at.rotate = within(parseFloat(args[0]!) || 0, -360, 360);
        }
        break;
      }

      case "border": border(SIDE, value); break;
      case "borderTop": case "borderRight": case "borderBottom": case "borderLeft": border([key.slice(6)], value); break;
      case "borderWidth": sides(value).forEach((v, i) => { const w = px(v, 0, 40); if (w !== undefined) box[`border${SIDE[i]}Width`] = w; }); break;
      case "borderTopWidth": case "borderRightWidth": case "borderBottomWidth": case "borderLeftWidth": { const w = px(value, 0, 40); if (w !== undefined) box[key] = w; break; }
      case "borderColor": case "borderTopColor": case "borderRightColor": case "borderBottomColor": case "borderLeftColor": { const c = readColor(value); if (c) box.borderColor = colorText(c); break; }
      case "borderStyle": { const v = word(value); if (v === "dashed" || v === "dotted") box.borderStyle = "dashed"; else if (v === "none") for (const side of SIDE) box[`border${side}Width`] = 0; break; }
      case "borderRadius": {
        const [a, b = a, c = a, d = b] = splitTop(String(value).split("/")[0]!, " ");
        [a, b, c, d].forEach((v, i) => { const r = readLength(v); if (r !== undefined) box[`border${CORNER[i]}Radius`] = typeof r === "string" ? (parseFloat(r) > 0 ? 2000 : 0) : within(r, 0, 2000); });
        break;
      }
      case "borderTopLeftRadius": case "borderTopRightRadius": case "borderBottomLeftRadius": case "borderBottomRightRadius": { const r = readLength(value); if (r !== undefined) box[key] = typeof r === "string" ? 2000 : within(r, 0, 2000); break; }
      case "outline": { const b = readBorder(value); if (b?.width && b.color) out.outline = { width: b.width, color: b.color, offset: out.outline?.offset ?? 0 }; break; }
      case "outlineOffset": out.outline = { width: 0, color: "", ...out.outline, offset: px(value, -40, 40) ?? 0 }; break;

      case "color": { const c = readColor(value); if (c) ink.color = colorText(c); break; }
      case "font": {
        const m = /^(?:(italic|normal)\s+)?(?:(\d{3}|bold|normal)\s+)?(\d*\.?\d+)px(?:\/(\d*\.?\d+)(px)?)?\s+(.+)$/i.exec(String(value).trim());
        if (!m) break;
        if (m[1]) ink.italic = m[1].toLowerCase() === "italic";
        if (m[2]) ink.weight = WEIGHT[m[2].toLowerCase()] ?? Number(m[2]);
        ink.size = within(Number(m[3]), 4, 200);
        if (m[4]) ink.line = m[5] ? { px: Number(m[4]) } : { by: Number(m[4]) };
        ink.family = family(m[6]);
        break;
      }
      case "fontSize": {
        const em = /^(\d*\.?\d+)(em|%)$/.exec(word(value));
        if (em) { ink.sizeBy = within(Number(em[1]) / (em[2] === "%" ? 100 : 1), 0.2, 10); break; }
        const v = px(value, 4, 200);
        if (v !== undefined) ink.size = v;
        break;
      }
      case "fontWeight": { const v = WEIGHT[word(value)] ?? number(value); if (v !== undefined) ink.weight = within(v, 100, 900); break; }
      case "fontFamily": ink.family = family(value); break;
      case "fontStyle": ink.italic = word(value) === "italic" || word(value) === "oblique"; break;
      case "lineHeight": {
        const n = number(value);
        // A bare number is a multiple, except the size of a line that React Native habits write (`lineHeight: 22`).
        if (n !== undefined) ink.line = n > 4 ? { px: within(n, 4, 300) } : { by: within(n, 0.7, 4) };
        else { const v = readLength(value, 100); if (typeof v === "number" && v > 0) ink.line = /em$/.test(word(value)) ? { by: within(v / 100, 0.7, 4) } : { px: within(v, 4, 300) }; else if (typeof v === "string") ink.line = { by: within(parseFloat(v) / 100, 0.7, 4) }; }
        break;
      }
      case "letterSpacing": {
        const em = /^(-?\d*\.?\d+)em$/.exec(word(value));
        if (em) ink.spacingBy = within(Number(em[1]), -0.2, 1); else { const v = px(value, -10, 40); if (v !== undefined) ink.spacing = v; else if (word(value) === "normal") ink.spacing = 0; }
        break;
      }
      case "textAlign": { const v = word(value); ink.align = v === "center" ? "center" : v === "right" || v === "end" ? "right" : "left"; break; }
      case "textTransform": { const v = word(value); ink.letters = v === "uppercase" ? "upper" : v === "lowercase" ? "lower" : v === "capitalize" ? "title" : undefined; break; }
      case "textDecoration": { const v = word(value); ink.underline = v.includes("underline"); ink.line_through = v.includes("line-through"); break; }
      case "whiteSpace": ink.nowrap = word(value) === "nowrap" || word(value) === "pre"; break;
      case "textOverflow": out.ellipsis = word(value) === "ellipsis"; break;
      case "lineClamp": { const v = number(value); if (v) out.clamp = within(Math.round(v), 1, 50); break; }
      case "objectFit": out.fit = word(value) === "contain" ? "contain" : "cover"; break;
      default: break;
    }
  }

  if (display === "none") return { ...EMPTY, box: { display: "none" } };
  out.flex = /flex|grid/.test(display);
  // `display: flex` alone is a row, as in CSS; a box with no display stacks its children, as a page does.
  out.row = direction ? direction.startsWith("row") : /flex/.test(display) && !out.columns;
  if (out.columns && !/grid/.test(display) && display) delete out.columns;

  const layers = paint.slice(0, 4).map((text) => readGradient(text, typeof box.width === "number" ? box.width : 300)).filter((l): l is FrameLayer => l !== null).reverse();
  // A gradient that is not drawn (conic) leaves its first colour rather than nothing.
  if (!color && paint.length && !layers.length) color = splitTop(paint[0]!.replace(/^[\w-]*gradient\(/i, "").replace(/\)$/, ""), ",").map((p) => readColor(splitTop(p, " ")[0])).find((c) => c != null) ?? null;
  if (clipText) {
    // Words painted with a gradient take its first colour.
    const first = layers[0]?.stops[0]?.color;
    if (first) ink.color = colorText(first);
  } else {
    if (color && color[3] > 0) out.fill = colorText(color);
    out.layers = layers;
  }
  // A blurred blob of colour (`filter: blur(60px)`) is a glow: a round fade from the colour to nothing.
  if (blurred >= 6 && (out.fill || out.layers.length)) {
    const c = color && color[3] > 0 ? color : out.layers[0]!.stops[0]!.color;
    delete out.fill;
    out.layers = [{ kind: "radial", x: "50%", y: "50%", rx: "50%", ry: "50%", circle: false, stops: [[0, 1], [0.3, 0.82], [0.55, 0.45], [0.8, 0.12], [1, 0]].map(([at, share]) => ({ at: at!, color: [c[0], c[1], c[2], c[3] * share!] as const })) }];
  }
  if (out.outline && !out.outline.width) delete out.outline;
  if (Object.keys(ink).length) out.ink = ink;
  if (Object.values(push).some(Boolean)) out.push = push;
  if (box.position === "absolute" && (Object.keys(place).length || shiftX || shiftY)) out.place = place;
  // A share of the parent as an offset means nothing to a box in the flow.
  if (shiftX || shiftY || out.move) out.move = { x: shiftX, y: shiftY, scale: out.move?.scale ?? 1, rotate: out.move?.rotate ?? 0 };
  if (out.move && !out.move.x && !out.move.y && out.move.scale === 1 && !out.move.rotate) delete out.move;
  for (const side of SIDE) if (box[`border${side}Width`] && !box.borderColor) box.borderColor = ink.color ?? "rgba(127, 127, 127, 0.4)";
  return out;
}

const styles = new WeakMap<object, FrameStyle>();
/** The style an agent wrote, read once for as long as the node keeps it. */
export function frameStyle(raw: unknown): FrameStyle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY;
  let style = styles.get(raw);
  if (!style) styles.set(raw, (style = parse(raw as Record<string, unknown>)));
  return style;
}

// ---- Text ------------------------------------------------------------------------------------------------------------

export const FRAME_INK: FrameInk = Object.freeze({ color: "rgba(17, 17, 17, 1)", auto: true, size: 16, weight: 400, family: "sans", line: null, align: "left", spacing: 0, italic: false, nowrap: false });
const LIGHT_INK = "rgba(245, 245, 247, 1)";
const inks = new WeakMap<FrameInk, WeakMap<FrameStyle, FrameInk>>();

/** What a box fills itself with, as one colour, or null when what is under it shows. */
export function groundOf(style: FrameStyle): string | null {
  const stop = style.layers.length ? style.layers[style.layers.length - 1]!.stops.find((s) => s.color[3] > 0.6)?.color : undefined;
  if (stop) return colorText(stop);
  const c = readColor(style.fill);
  return c && c[3] > 0.6 ? style.fill! : null;
}

/** The text style inside a box: its parent's with its own on top. The same object for the same two, so memoised views hold. */
export function frameInk(parent: FrameInk, style: FrameStyle): FrameInk {
  const ground = parent.auto && !style.ink?.color ? groundOf(style) : null;
  if (!style.ink && !ground) return parent;
  let mine = inks.get(parent);
  if (!mine) inks.set(parent, (mine = new WeakMap()));
  let ink = mine.get(style);
  if (!ink) {
    const { sizeBy, spacingBy, ...own } = style.ink ?? {};
    const size = own.size ?? (sizeBy ? within(parent.size * sizeBy, 4, 200) : parent.size);
    const next: FrameInk = { ...parent, ...own, size, spacing: spacingBy !== undefined ? spacingBy * size : own.spacing ?? parent.spacing };
    if (own.color) next.auto = false;
    else if (ground) next.color = lightness(readColor(ground)!) < 0.5 ? LIGHT_INK : FRAME_INK.color;
    mine.set(style, (ink = Object.freeze(next)));
  }
  return ink;
}

/** A line's height in canvas px. */
export const inkLine = (ink: FrameInk): number => (ink.line === null ? ink.size * (ink.size >= 20 ? 1.2 : 1.4) : "px" in ink.line ? ink.line.px : ink.size * ink.line.by);
export function inkText(ink: FrameInk, text: string): string {
  return ink.letters === "upper" ? text.toUpperCase() : ink.letters === "lower" ? text.toLowerCase() : ink.letters === "title" ? text.replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : text;
}

// ---- Size and order --------------------------------------------------------------------------------------------------

const SCALED = /^(width|height|min|max|flexBasis|padding|margin|rowGap|columnGap|top|right|bottom|left|border.*(Width|Radius))/;
/** The box's keys at `k` times their size. A hairline stays one. */
export function scaleBox(box: FrameStyle["box"], k: number): Record<string, number | string> {
  if (k === 1) return { ...box };
  const out: Record<string, number | string> = {};
  for (const key of Object.keys(box)) {
    const v = box[key]!;
    out[key] = typeof v !== "number" || !SCALED.test(key) ? v : /^border.*Width$/.test(key) ? Math.max(Math.min(1, v), v * k) : v * k;
  }
  return out;
}

/** A box's size in canvas px where it is known without laying anything out; gradients and grids read it. */
export interface FrameSize {
  width?: number;
  height?: number;
  /** Set when the box is as wide as what it holds: the most it may be. */
  loose?: number;
  /** Set when the row decides the width: no more than this. */
  under?: number;
}
const n = (v: unknown) => (typeof v === "number" ? v : 0);
const share = (v: unknown, of: number | undefined) => (typeof v === "number" ? v : typeof v === "string" && of !== undefined ? (parseFloat(v) / 100) * of : undefined);
/** `parent`: the room inside the parent. `row`: the parent lays its children side by side. `given`: the width a row gave it. */
export function frameSize(style: FrameStyle, parent: FrameSize, row: boolean, stretched = true, given?: number): FrameSize {
  const { box, place } = style;
  const absolute = box.position === "absolute";
  let width = given ?? share(box.width, parent.width), height = share(box.height, parent.height);
  if (absolute) {
    const l = box.left ?? place?.left, r = box.right ?? place?.right, t = box.top ?? place?.top, b = box.bottom ?? place?.bottom;
    if (width === undefined && l !== undefined && r !== undefined && parent.width !== undefined) width = parent.width - share(l, parent.width)! - share(r, parent.width)!;
    if (height === undefined && t !== undefined && b !== undefined && parent.height !== undefined) height = parent.height - share(t, parent.height)! - share(b, parent.height)!;
  } else if (!row && stretched && width === undefined && !box.alignSelf && !style.push?.left && !style.push?.right && parent.width !== undefined) width = parent.width - n(box.marginLeft) - n(box.marginRight);
  const most = share(box.maxWidth, parent.width);
  // A box that takes a share of a row is as wide as the row says, and so is all in it; any other is as wide as its words.
  const held = row && !absolute && n(box.flexGrow) > 0 && parent.loose === undefined;
  const room = parent.width ?? parent.loose ?? parent.under;
  const flows = !row && !absolute && stretched && !box.alignSelf && parent.loose === undefined;
  const loose = width === undefined && !held && !flows ? room : undefined;
  if (width !== undefined && most !== undefined) width = Math.min(width, most);
  if (typeof box.aspectRatio === "number") { if (height === undefined && width !== undefined) height = width / box.aspectRatio; else if (width === undefined && height !== undefined) width = height * box.aspectRatio; }
  return { ...(width !== undefined ? { width: Math.max(0, width) } : loose !== undefined ? { loose: most === undefined ? loose : Math.min(loose, most) } : room !== undefined ? { under: room } : {}), ...(height !== undefined ? { height: Math.max(0, height) } : {}) };
}
/** The room inside a box of that size. */
export function innerSize({ box }: FrameStyle, size: FrameSize): FrameSize {
  const across = n(box.paddingLeft) + n(box.paddingRight) + n(box.borderLeftWidth) + n(box.borderRightWidth), down = n(box.paddingTop) + n(box.paddingBottom) + n(box.borderTopWidth) + n(box.borderBottomWidth);
  return { ...(size.width !== undefined ? { width: Math.max(0, size.width - across) } : size.loose !== undefined ? { loose: Math.max(0, size.loose - across) } : size.under !== undefined ? { under: Math.max(0, size.under - across) } : {}), ...(size.height !== undefined ? { height: Math.max(0, size.height - down) } : {}) };
}

/** The widths of a row's boxes when they follow from the row's own: each is fixed or takes a share from nothing (`flex: 1`). */
export function rowWidths(styles: readonly (FrameStyle | null)[], width: number | undefined, gap: number): number[] | null {
  if (width === undefined || styles.length === 0) return null;
  let left = width - gap * (styles.length - 1), shares = 0;
  for (const style of styles) {
    if (!style || style.push) return null;
    const { box } = style;
    left -= n(box.marginLeft) + n(box.marginRight);
    if (box.maxWidth !== undefined || box.minWidth) return null;
    if (n(box.flexGrow) > 0 && box.flexBasis === 0) shares += n(box.flexGrow);
    else if (typeof box.width === "number" && !n(box.flexGrow)) left -= box.width;
    else return null;
  }
  if (left < 0) return null;
  return styles.map((style) => (n(style!.box.flexGrow) > 0 ? (left * n(style!.box.flexGrow)) / shares : n(style!.box.width)));
}

/** A grid as rows of cells: neither renderer has CSS's grid, and a row of flex items with bases is the same picture. */
export function frameRows<T>(columns: NonNullable<FrameStyle["columns"]>, cells: readonly { item: T; span: number }[], width: number | undefined, gap: number): { tracks: readonly FrameTrack[]; rows: { item: T; from: number; span: number }[][] } {
  const tracks = columns.fill === undefined ? columns.tracks : Array.from({ length: within(Math.floor(((width ?? 340) + gap) / (columns.fill + gap)), 1, 24) }, () => ({ fr: 1 }) as FrameTrack);
  const rows: { item: T; from: number; span: number }[][] = [];
  let at = tracks.length;
  for (const cell of cells) {
    const span = Math.min(tracks.length, cell.span);
    if (at + span > tracks.length) { rows.push([]); at = 0; }
    rows[rows.length - 1]!.push({ item: cell.item, from: at, span });
    at += span;
  }
  return { tracks, rows };
}
/** The widths of a grid's columns when its own is known and none sizes itself to its content. */
export function trackWidths(tracks: readonly FrameTrack[], width: number | undefined, gap: number): number[] | null {
  if (width === undefined || tracks.some((t) => "auto" in t)) return null;
  const fixed = tracks.reduce((sum, t) => sum + ("px" in t ? t.px : 0), gap * (tracks.length - 1)), fr = tracks.reduce((sum, t) => sum + ("fr" in t ? t.fr : 0), 0);
  return tracks.map((t) => ("px" in t ? t.px : "fr" in t ? (Math.max(0, width - fixed) * t.fr) / (fr || 1) : 0));
}

/**
 * The order children are painted in, as CSS stacks them: a renderer paints in document order, so an absolute box written first
 * would lie under what follows it. Only absolute boxes move; the rest keep the order they are laid out in.
 */
export function paintOrder<T>(items: readonly T[], styleOf: (item: T) => FrameStyle | null): readonly T[] {
  const floats = (s: FrameStyle | null) => s?.box.position === "absolute";
  if (!items.some((item) => floats(styleOf(item)))) return items;
  const under: T[] = [], out: T[] = [], over: { item: T; z: number }[] = [];
  let waiting: T[] = [];
  for (const item of items) {
    const style = styleOf(item), z = style?.z ?? 0;
    if (!floats(style)) {
      // What follows and is positioned too stacks above what waits.
      if (style?.box.position === "relative") { out.push(...waiting); waiting = []; }
      out.push(item);
    } else if (z < 0) under.push(item);
    else if (z > 0) over.push({ item, z });
    else waiting.push(item);
  }
  return [...under, ...out, ...waiting, ...over.sort((a, b) => a.z - b.z).map((o) => o.item)];
}

// ---- The canvas ------------------------------------------------------------------------------------------------------

export type FrameDevice = "phone" | "window" | "none";
/** The canvas's own size. Without a height it is as tall as what is on it. */
export function frameCanvas(props: Readonly<Record<string, unknown>>): { device: FrameDevice; width: number; height?: number; radius: number } {
  const device = props.device === "phone" || props.device === "window" ? props.device : "none";
  const base = device === "none" ? FRAME.bare : FRAME[device];
  const width = within(number(props.width) ?? base.width, FRAME.least, FRAME.most);
  const height = number(props.height) ?? (device === "none" ? undefined : Math.round((width * FRAME[device].height) / FRAME[device].width));
  const radius = device === "phone" ? Math.round((width / FRAME.phone.width) * FRAME.phone.radius) : base.radius;
  return { device, width, radius, ...(height !== undefined ? { height: within(height, FRAME.least, FRAME.tallest) } : {}) };
}
/** How much of its size a canvas is drawn at in `room` px: whole, never larger than life, and no taller than `tall`. */
export function frameScale(canvas: { width: number; height?: number }, room: number, tall: number): number {
  return Math.max(0.05, Math.min(1, room / canvas.width, canvas.height ? tall / canvas.height : 1));
}
