// Words on a `Frame`'s canvas: which neighbours are one line of text, and how narrow a part of a row may get. The desktop reads
// them the same way (`apps/gpuix/src/ui/render/frameParts.tsx`); here one native text holds a line in several styles.
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { frameInk, frameStyle, inkText, type FrameInk, type FrameSize, type FrameStyle } from "../../../../../packages/kybern-client/src/ui/frame.ts";
import { textWidth } from "./metrics.ts";

export const styleOf = (node: UiNode): FrameStyle | null => (node.kind === "element" ? frameStyle(node.props.style) : null);
const isInline = (node: UiNode) => node.kind === "text" || (node.kind === "element" && node.props.inline === true);
const blank = (node: UiNode) => node.kind === "text" && !node.text.trim();
const isWords = (node: UiNode) => node.kind === "text" || (node.kind === "element" && node.type === "FrameText");

/** A child of a box: one node, or a run of words. */
export type Item = { key: string; style: FrameStyle | null; nodes: readonly UiNode[]; run: boolean };
/** A box's children: neighbouring words are one line of text, unless the box sets each beside the next (`apart`). */
export function itemsOf(nodes: readonly UiNode[], apart: boolean): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (blank(node)) continue;
    let to = i + 1;
    if (!apart && isInline(node)) {
      // A paragraph joins only words that stand bare beside it.
      while (to < nodes.length && (isInline(nodes[to]!) || (isWords(nodes[to]!) && nodes.slice(i, to + 2).some((n) => n.kind === "text" && !blank(n))))) to++;
      while (blank(nodes[to - 1]!)) to--;
    }
    const part = nodes.slice(i, to);
    const run = part.length > 1 || node.kind === "text";
    out.push({ key: node.id, style: run ? null : styleOf(node), nodes: part, run });
    i = to - 1;
  }
  return out;
}

/** A stretch of a line in one style; `press`: the element to tap. Or a part that is not words (an icon in a sentence). */
export type Piece = { key: string; ink: FrameInk; text: string; press?: UiElement } | { key: string; ink: FrameInk; node: UiElement };
export function piecesOf(nodes: readonly UiNode[], ink: FrameInk, press?: UiElement): Piece[] {
  const out: Piece[] = [];
  for (const node of nodes) {
    if (node.kind === "text") out.push({ key: node.id, ink, text: inkText(ink, node.text.replace(/[ \t\r]*\n[ \t\r]*/g, "\n").replace(/[ \t]+/g, " ")), ...(press ? { press } : {}) });
    else if (node.kind !== "element") continue;
    else if (node.type === "FrameText" && !boxed(frameStyle(node.props.style))) out.push(...piecesOf(node.children, frameInk(ink, frameStyle(node.props.style)), node.props.onClick ? node : press));
    else out.push({ key: node.id, node, ink });
  }
  return out;
}
/** A style that makes a box of its words: a pill, a margin, a fill. */
const boxed = (style: FrameStyle) => !!style.fill || style.layers.length > 0 || Object.keys(style.box).some((key) => key !== "opacity" && key !== "position");

/** The words of a line without the space at its ends. */
export function trimmed(pieces: Piece[]): Piece[] {
  const list = pieces.filter((p) => !("text" in p) || p.text);
  const first = list[0], last = list[list.length - 1];
  if (first && "text" in first) list[0] = { ...first, text: first.text.replace(/^\s+/, "") };
  if (last && "text" in last) { const now = list[list.length - 1] as typeof last; list[list.length - 1] = { ...now, text: now.text.replace(/\s+$/, "") }; }
  return list;
}

export const wordsIn = (nodes: readonly UiNode[]): string => nodes.map((n) => (n.kind === "text" ? n.text : n.kind === "element" ? wordsIn(n.children) : "")).join(" ").replace(/\s+/g, " ").trim();

const n = (v: unknown) => (typeof v === "number" ? v : 0);
const spaced = (text: string, ink: FrameInk) => textWidth(text, ink.size, ink.weight >= 600) + text.length * ink.spacing;

type Widths = { least: number; most: number };
const widths = new WeakMap<UiElement, { ink: FrameInk; is: Widths }>();
/** How wide a part is: with every line broken where it can be, and with none broken. Added up from the letters, a hair wide. */
export function widthsOf(node: UiNode, above: FrameInk): Widths {
  if (node.kind === "text") return wordsWide(node.text, above);
  if (node.kind !== "element") return { least: 0, most: 0 };
  const known = widths.get(node);
  if (known?.ink === above) return known.is;
  const style = frameStyle(node.props.style), { box } = style, ink = frameInk(above, style);
  const edge = n(box.paddingLeft) + n(box.paddingRight) + n(box.borderLeftWidth) + n(box.borderRightWidth);
  const items = itemsOf(node.children, style.row || !!style.columns).filter((item) => item.style?.box.position !== "absolute");
  const each = items.map((item): Widths => {
    if (!item.run) { const w = widthsOf(item.nodes[0]!, ink), out = n(item.style?.box.marginLeft) + n(item.style?.box.marginRight); return { least: w.least + out, most: w.most + out }; }
    const parts = item.nodes.map((c) => widthsOf(c, ink));
    return { least: Math.max(0, ...parts.map((w) => w.least)), most: parts.reduce((sum, w) => sum + w.most, 0) };
  });
  const sum = (key: keyof Widths) => each.reduce((all, w) => all + w[key], n(box.columnGap) * Math.max(0, each.length - 1));
  const widest = (key: keyof Widths) => Math.max(0, ...each.map((w) => w[key]));
  let is: Widths = { least: edge + (style.row && box.flexWrap !== "wrap" ? sum("least") : widest("least")), most: edge + (style.row ? sum("most") : widest("most")) };
  if (typeof box.width === "number") is = { least: box.width, most: box.width };
  // What clips or ends in an ellipsis may get as narrow as it must, as in CSS.
  else if (box.overflow || box.overflowX || box.overflowY || style.ellipsis || style.clamp || typeof box.width === "string") is = { ...is, least: 0 };
  if (box.minWidth !== undefined) is = { least: n(box.minWidth), most: Math.max(is.most, n(box.minWidth)) };
  if (typeof box.maxWidth === "number") is = { least: Math.min(is.least, box.maxWidth), most: Math.min(is.most, box.maxWidth) };
  widths.set(node, { ink: above, is });
  return is;
}
function wordsWide(text: string, ink: FrameInk): Widths {
  const said = inkText(ink, text).replace(/\s+/g, " ").trim(), most = spaced(said, ink);
  return { most, least: ink.nowrap ? most : Math.max(0, ...said.split(" ").map((w) => (w.length > 24 ? 0 : spaced(w, ink)))) };
}

/**
 * The floors under the parts of a row. CSS never makes one narrower than its longest word; React Native goes on and breaks the word.
 * The sums are a hair wide, so a row that has room for everything gets no floors: each part is then as wide as it is.
 */
export function rowFloors(items: readonly Item[], ink: FrameInk, room: number | undefined, gap: number): (number | undefined)[] {
  const each = items.map((item) => (item.run ? null : widthsOf(item.nodes[0]!, ink)));
  const shares = (item: Item) => item.style?.box.flexBasis === 0;
  const needs = items.reduce((sum, item, i) => sum + (item.run ? wordsWide(wordsIn(item.nodes), ink).most : shares(item) ? each[i]!.least : each[i]!.most) + n(item.style?.box.marginLeft) + n(item.style?.box.marginRight), gap * Math.max(0, items.length - 1));
  const tight = room === undefined || needs > room * 0.98;
  // Equal shares get one only where a word is wider than the share: React Native would hand out the room on top of it.
  const grow = (item: Item) => n(item.style?.box.flexGrow), all = items.reduce((sum, item) => sum + (shares(item) ? grow(item) : 0), 0);
  const free = room === undefined ? 0 : room - needs + items.reduce((sum, item, i) => sum + (shares(item) ? each[i]!.least : 0), 0);
  return items.map((item, i) => (each[i] && (shares(item) ? room !== undefined && each[i]!.least > (free * grow(item)) / (all || 1) : tight) ? Math.min(each[i]!.least, room ?? Infinity) || undefined : undefined));
}

/** Words beside other things in a row: a few keep their one line, more start whole and give way down to the longest word. */
export function besideWords(nodes: readonly UiNode[], ink: FrameInk, room: FrameSize): { flexShrink: number; minWidth?: number } {
  const text = inkText(ink, wordsIn(nodes)), most = room.width ?? room.loose ?? room.under ?? 390;
  return ink.nowrap || spaced(text, ink) <= most * 0.8 ? { flexShrink: 0 } : { flexShrink: 1, minWidth: Math.min(most, wordsWide(text, ink).least) };
}

/**
 * Android draws letters at whole screen pixels and rounds up, so a line comes out up to two percent wide and may break early.
 * The size below, with the rest of the width spread between the letters, breaks where the author's size does.
 */
export function wholePixels(size: number, density: number): { size: number; spacing: number } {
  const drawn = Math.floor(size * density + 0.02) / density;
  return { size: drawn - 0.01 / density, spacing: Math.max(0, size - drawn) * 0.55 };
}
