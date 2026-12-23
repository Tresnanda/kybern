// A `Gallery` before it is drawn, the same on every client: what its pictures are (whatever way an agent wrote them down) and
// where each stands. Sizes are arithmetic on the block's width and the pictures' shapes, so a row is right on its first frame.
//
//   uiGalleryParts   the children as sections of pictures, and what stands between them
//   uiPictureRows    pictures side by side at one height, wrapped; never cropped, never larger than they are
//   uiComparePair    two pictures at one scale, side by side or one over the other
import type { UiElement, UiNode } from "./contract.ts";

export interface UiPicture {
  id: string;
  src: string;
  alt: string;
  /** The words under it. */
  caption: string;
  /** What it is among its neighbours: "Before". */
  label: string;
  /** Its size in pixels, when the agent gave both sides. */
  size?: UiPictureSize;
}
export interface UiPictureSize {
  width: number;
  height: number;
}

export type UiGalleryPart = { kind: "pictures"; id: string; title?: string; pictures: UiPicture[] } | { kind: "node"; id: string; node: UiNode };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const side = (value: unknown): number => (typeof value === "number" && value >= 1 ? value : 0);

export function uiPicture(node: UiElement): UiPicture {
  const { src, alt, caption, label, width, height } = node.props;
  const size = side(width) && side(height) ? { width: side(width), height: side(height) } : undefined;
  return { id: node.id, src: text(src), alt: text(alt), caption: text(caption), label: text(label), ...(size ? { size } : {}) };
}

/** What to call a picture where only words can stand for it. */
export const uiPictureName = (picture: UiPicture): string => picture.caption || picture.label || picture.alt || uiFileName(picture.src) || "Picture";
/** The last part of a path or an address, without what follows `?`. */
export function uiFileName(src: string): string {
  const name = src.replace(/^https?:\/\/[^/]*/i, "").replace(/[?#].*$/, "").split(/[\\/]/).filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** Elements that only hold others: a gallery lays pictures out itself. */
const HOLDS = new Set(["Stack", "Grid", "Card", "List", "Item", "Group", "Table", "Row", "Cell"]);
const WORDS = new Set(["Text", "Badge", "Heading", "Code", "Kbd"]);
/** A caption is a phrase; more than this beside a picture is prose. */
const CAPTION_CHARS = 160;

const wordsOf = (nodes: readonly UiNode[]): string => nodes.map((n) => (n.kind === "text" ? n.text : n.kind === "element" ? wordsOf(n.children) : "")).join("");
const count = (nodes: readonly UiNode[]): number => nodes.reduce((sum, n) => sum + (n.kind !== "element" ? 0 : n.type === "Image" ? 1 : HOLDS.has(n.type) ? count(n.children) : 0), 0);

/**
 * A gallery's children in order. A heading, or the title of a card around several pictures, starts a section; words right after a
 * picture that has none are its caption, as they are when both share a wrapper. Anything else keeps its place between sections.
 */
export function uiGalleryParts(children: readonly UiNode[]): UiGalleryPart[] {
  const parts: UiGalleryPart[] = [];
  let title: string | undefined;
  /** The picture the next words may belong to. */
  let bare: UiPicture | null = null;
  const add = (picture: UiPicture) => {
    const last = parts[parts.length - 1];
    if (last?.kind === "pictures" && title === undefined) last.pictures.push(picture);
    else parts.push({ kind: "pictures", id: picture.id, ...(title ? { title } : {}), pictures: [picture] });
    title = undefined;
    bare = picture.caption ? null : picture;
  };
  const walk = (nodes: readonly UiNode[]) => {
    for (const node of nodes) {
      const words = node.kind === "text" || (node.kind === "element" && WORDS.has(node.type)) ? wordsOf([node]).replace(/\s+/g, " ").trim() : "";
      if (node.kind === "text" && !words) continue;
      if (node.kind === "element" && node.type === "Image") {
        add(uiPicture(node));
        continue;
      }
      if (node.kind === "element" && node.type === "Heading") {
        title = words;
        bare = null;
        continue;
      }
      if (words && bare && words.length <= CAPTION_CHARS) {
        bare.caption = words;
        bare = null;
        continue;
      }
      if (node.kind === "element" && HOLDS.has(node.type)) {
        const pictures = count(node.children), name = text(node.props.title);
        if (pictures === 1) {
          const at = parts.length;
          const before = lastPicture(parts);
          bare = null;
          walk(node.children.filter((n) => count([n]) > 0));
          const mine = lastPicture(parts);
          const rest = [name, text(node.props.detail), wordsOf(node.children.filter((n) => count([n]) === 0))].filter(Boolean).join(". ").replace(/\s+/g, " ").trim();
          if (mine && mine !== before && !mine.caption && rest.length <= CAPTION_CHARS) mine.caption = rest;
          else if (rest && at <= parts.length) parts.push({ kind: "node", id: `${node.id}:words`, node: { kind: "text", id: `${node.id}:words`, text: rest } });
          bare = null;
          continue;
        }
        if (pictures > 1) {
          if (name) title = name;
          walk(node.children);
          continue;
        }
      }
      if (title !== undefined) parts.push(heading(node.id, title));
      title = undefined;
      bare = null;
      parts.push({ kind: "node", id: node.id, node });
    }
  };
  walk(children);
  if (title) parts.push(heading("last", title));
  return parts;
}
const heading = (id: string, words: string): UiGalleryPart => ({
  kind: "node",
  id: `${id}:title`,
  node: { kind: "element", id: `${id}:title`, type: "Heading", props: { level: 3 }, children: [{ kind: "text", id: `${id}:title.0`, text: words }] },
});
function lastPicture(parts: readonly UiGalleryPart[]): UiPicture | undefined {
  const last = parts[parts.length - 1];
  return last?.kind === "pictures" ? last.pictures[last.pictures.length - 1] : undefined;
}

/** Pictures two by two: `compare` with more than two of them is more than one comparison. The odd one out stands alone. */
export function uiComparePairs(pictures: readonly UiPicture[]): { pairs: [UiPicture, UiPicture][]; rest: UiPicture[] } {
  const pairs: [UiPicture, UiPicture][] = [];
  for (let i = 0; i + 1 < pictures.length; i += 2) pairs.push([pictures[i]!, pictures[i + 1]!]);
  return { pairs, rest: pictures.length % 2 ? pictures.slice(-1) : [] };
}
/** The words over the two sides. */
export function uiCompareLabels([a, b]: readonly [UiPicture, UiPicture]): [string, string] {
  return [a.label || a.caption || "Before", b.label || b.caption || "After"];
}

/** A picture's shape before it has loaded: what its name, its frame or its neighbours say, else a desktop screenshot's. */
export function uiGuessShape(picture: UiPicture, device: string, known: readonly number[]): number {
  if (picture.size) return shapeOf(picture.size);
  const phone = /\b(phone|mobile|iphone|android|ios)\b/i.test(`${picture.caption} ${picture.label} ${picture.alt} ${picture.src.replace(/[-_./]/g, " ")}`);
  if (device === "phone" || phone) return PHONE;
  if (known.length) return [...known].sort((a, b) => a - b)[known.length >> 1]!;
  return 1.6;
}
const PHONE = 9 / 19.5;
/** Width over height, within what can be drawn: a strip a thousand times longer than wide is a line. */
export const shapeOf = (size: UiPictureSize): number => Math.max(0.05, Math.min(20, size.width / size.height));

/** What a frame adds around its picture, in points. */
export interface UiFrame {
  x: number;
  y: number;
}

export interface UiPictureRow {
  from: number;
  /** Past the last. */
  to: number;
  /** The height the pictures of the row are drawn at (`uiPictureSize` has the one exception). */
  height: number;
}

export interface UiPictureLayout {
  width: number;
  gap: number;
  frame?: UiFrame;
  /** Per picture: the width its longest word needs under it. */
  words?: readonly number[];
  /** Per picture: its height in pixels, once known. */
  most?: readonly (number | undefined)[];
}

/** The narrowest a picture may stand and still say what it is. */
const NARROW = 72;
/** A page longer than any screen: at its neighbours' height it would be a sliver, so it stands as wide as this and hangs below them. */
const LONG_SHAPE = 0.42, LONG = 84;
const longWidth = (shape: number, cap: number) => Math.min(LONG, cap * shape);
/** How large a picture of a row is drawn. */
export function uiPictureSize(row: UiPictureRow, shape: number, width: number): UiPictureSize {
  const own = row.height * shape, least = shape < LONG_SHAPE ? longWidth(shape, uiPictureCap(width)) : 0;
  return own >= least ? { width: own, height: row.height } : { width: least, height: least / shape };
}

/** The tallest a picture stands in a column of `width`. */
export const uiPictureCap = (width: number): number => Math.round(Math.min(520, Math.max(300, width * 0.65)));

/**
 * Pictures in order, in rows of one height each that fill the width where they can. A row aims at pictures of about the same area,
 * so phone screenshots stand several in a row and desktop ones one or two. Pictures of one shape keep one size in every row.
 */
export function uiPictureRows(shapes: readonly number[], { width, gap, frame = { x: 0, y: 0 }, words = [], most = [] }: UiPictureLayout): UiPictureRow[] {
  const n = shapes.length;
  if (!n || width <= 0) return [];
  const cap = uiPictureCap(width);
  const area = Math.max(40_000, 0.14 * width * width) * (n > 12 ? 0.75 : 1);
  const aim = (shape: number) => Math.min(cap, Math.sqrt(area / shape));
  /** The row from `from` to `to`, and what is wrong with it per picture. */
  const measure = (from: number, to: number) => {
    let sum = 0, tallest = 0;
    for (let i = from; i < to; i++) {
      sum += shapes[i]!;
      tallest = Math.max(tallest, most[i] ?? Infinity);
    }
    const held = to - from, whole = width - gap * (held - 1) - frame.x * held, want = aim(sum / held);
    // Long pages that would be slivers keep their own width; the others share what is left.
    let room = whole;
    if (held > 1) {
      for (let i = from; i < to; i++) {
        const shape = shapes[i]!, least = longWidth(shape, cap);
        if (shape >= LONG_SHAPE || (whole / sum) * shape >= least || sum - shape < 0.1) continue;
        room -= least;
        sum -= shape;
      }
    }
    const full = room / sum;
    const top = Math.min(cap, tallest);
    // A row that nearly fills the width fills it: an edge a few points short looks like a mistake.
    const height = full <= Math.min(top * 1.1, tallest, n === 1 ? Infinity : want * 1.75) ? full : Math.min(top, full, n === 1 ? Infinity : want * 1.25);
    let cost = Math.log(Math.max(1, height) / want) ** 2 + (1 - (height * sum) / room) * 0.6;
    for (let i = from; i < to; i++) {
      const has = Math.max(height * shapes[i]!, shapes[i]! < LONG_SHAPE ? longWidth(shapes[i]!, cap) : 0);
      const need = Math.max(Math.min(NARROW, cap * shapes[i]!), words[i] ?? 0);
      if (has < need) cost += 2 + (1 - has / need) * 4;
    }
    return { height, cost };
  };
  const widest = Math.max(...shapes), narrowest = Math.min(...shapes);
  if (widest / narrowest < 1.03) {
    // One shape: a grid. A last row of one is a stray, and three pictures are a row or a column.
    let best = { across: 1, height: 0, cost: Infinity };
    for (let across = 1; across <= Math.min(n, 8); across++) {
      const { height, cost } = measure(0, across);
      const left = n % across;
      const total = cost + (left === 1 ? (n === 3 ? 0.35 : 0.2) : left ? 0.08 : 0);
      if (total < best.cost) best = { across, height, cost: total };
    }
    const rows: UiPictureRow[] = [];
    for (let from = 0; from < n; from += best.across) rows.push({ from, to: Math.min(n, from + best.across), height: best.height });
    return rows;
  }
  // The breaks with the least wrong over all pictures (each row weighs as many as it holds).
  const cost = [0, ...shapes.map(() => Infinity)], back = [0, ...shapes.map(() => 0)], heights = [0, ...shapes.map(() => 0)];
  for (let to = 1; to <= n; to++) {
    for (let from = Math.max(0, to - 8); from < to; from++) {
      const row = measure(from, to), total = cost[from]! + row.cost * (to - from);
      if (total < cost[to]!) {
        cost[to] = total;
        back[to] = from;
        heights[to] = row.height;
      }
    }
  }
  const rows: UiPictureRow[] = [];
  for (let to = n; to > 0; to = back[to]!) rows.unshift({ from: back[to]!, to, height: heights[to]! });
  return rows;
}

export interface UiComparePlace {
  /** Side by side, or one above the other where half the width shows nothing. */
  stacked: boolean;
  /** Each picture's drawn size, side by side. */
  side: [UiPictureSize, UiPictureSize];
  /** Each picture's drawn size, one over the other from the same top left corner. */
  over: [UiPictureSize, UiPictureSize];
}

/**
 * Two pictures of the same thing at one scale: both as wide as each other, their tops level, so a longer page is longer. Shapes
 * that cannot be the same thing (a phone and a desktop) share a height instead.
 */
export function uiComparePair(a: number, b: number, { width, gap, frame = { x: 0, y: 0 }, most = [] }: UiPictureLayout): UiComparePlace {
  const cap = uiPictureCap(width);
  const largest = Math.max(most[0] ?? Infinity, most[1] ?? Infinity);
  const alike = Math.max(a / b, b / a) <= 1.7;
  const at = (w: number, shape: number): UiPictureSize => ({ width: w, height: w / shape });
  const tall = (h: number, shape: number): UiPictureSize => ({ width: h * shape, height: h });
  const half = (width - gap) / 2 - frame.x, whole = width - frame.x;
  // A picture as long as a page may pass the cap by half before it is too thin to read.
  const limit = (w: number, shape: number) => Math.min(w, Math.max(cap * shape, Math.min(NARROW * 1.5, cap * 1.5 * shape)), largest * shape);
  if (!alike) {
    const height = Math.min(cap, largest, (width - gap - frame.x * 2) / (a + b));
    const over = Math.min(cap, largest, whole / Math.max(a, b));
    return { stacked: false, side: [tall(height, a), tall(height, b)], over: [tall(over, a), tall(over, b)] };
  }
  const longer = Math.min(a, b);
  const stacked = half < 160 && longer >= 1;
  const w = limit(stacked ? whole : half, longer), o = limit(whole, longer);
  return { stacked, side: [at(w, a), at(w, b)], over: [at(o, a), at(o, b)] };
}
