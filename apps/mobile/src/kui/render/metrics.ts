// Pure layout decisions for blocks: how wide text will be, how many columns fit, how a table shares its width, which
// neighbours join into one list. Widths are estimates in Inter (a little wider than SF, so they err on the side of
// room), known before the first frame: nothing measures itself and then jumps.
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";

/** Advance widths in em, by the kind of character. */
function charWidth(c: string): number {
  if (/[0-9$€£¥+−]/.test(c)) return 0.64;
  if (/[iljtfrI.,:;'’|!()[\]·/]/.test(c)) return 0.35;
  if (c === " " || c === "\u00a0") return 0.28;
  if (/[mwMW@%—]/.test(c)) return 0.9;
  if (/[A-Z]/.test(c)) return 0.71;
  return c.charCodeAt(0) > 0x2e80 ? 1 : 0.6;
}
/** A line of text at `size` points, unwrapped. */
export function textWidth(text: string, size: number, bold = false): number {
  let em = 0;
  for (const c of text) em += charWidth(c);
  return em * size * (bold ? 1.04 : 1);
}

/** `29.2 min` as its number and its unit; a sign or `%`/`°` stays with the number. Null when it is not one quantity. */
export function splitQuantity(value: string): { number: string; unit: string } | null {
  const m = /^([-+−≈~<>]?\s?[$€£¥]?\d[\d.,:]*(?:[%°×]|[kKMBT](?![a-zA-Z]))?)\s*([a-zA-Zµ][^\d]{0,11})?$/.exec(value.trim());
  if (!m) return null;
  return { number: m[1]!, unit: m[2] ?? "" };
}

/** A clock: `25:00`, `1:02:09`. */
export const isClock = (text: string) => /^\d{1,3}:\d{2}(:\d{2})?([.,]\d)?$/.test(text.trim());

/** The words of a subtree, as one line. */
function words(nodes: readonly UiNode[]): string {
  return nodes
    .map((n) => (n.kind === "text" ? n.text : n.kind === "element" ? words(n.children) : ""))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** `Stat` value sizes, largest first: a row picks one for all its stats, so none is drawn smaller than its neighbour. */
export const STAT_SIZES = [28, 24, 22, 20] as const;
/** The unit beside a stat's number. */
export const unitSize = (size: number) => (size > 20 ? 15 : 13);

export function statValueWidth(value: string, size: number, factor: number): number {
  const q = splitQuantity(value);
  return factor * (q ? textWidth(q.number, size, true) + (q.unit ? 4 + textWidth(q.unit, unitSize(size)) : 0) : textWidth(value, size, true));
}

/** Text longer than this is prose: it wraps well at `PROSE_MIN`. Shorter text should stay on one line. */
const PROSE_CHARS = 34;
const PROSE_MIN = 150;
const CAP = 240;
const TEXT_SIZE: Record<string, number> = { sm: 15, md: 17, lg: 20 };
const LIST_LIKE = new Set(["Chart", "Table", "Choice", "Steps", "Tabs", "Code", "File", "Diff", "Commit", "Pr", "Task", "Note", "Thread", "Terminal"]);

/** The narrowest a node can be drawn without its content breaking badly. `factor`: the reader's text size. */
export function minWidthOf(node: UiNode, factor: number): number {
  const line = (text: string, size: number, bold = false) =>
    text.length > PROSE_CHARS ? PROSE_MIN * Math.min(factor, 1.4) : textWidth(text, size, bold) * factor;
  if (node.kind === "text") return Math.min(CAP * factor, line(node.text.replace(/\s+/g, " ").trim(), 17));
  if (node.kind === "error") return PROSE_MIN;
  const inner = () => node.children.reduce((most, child) => Math.max(most, minWidthOf(child, factor)), 0);
  switch (node.type) {
    case "Card":
      return 32 + Math.max(inner(), line(String(node.props.title ?? ""), 15, true));
    case "Stat":
      return Math.max(statValueWidth(String(node.props.value ?? ""), STAT_SIZES[1], factor), textWidth(String(node.props.label ?? ""), 13) * factor * 0.6);
    case "Text":
      return Math.min(CAP * factor, line(words(node.children), TEXT_SIZE[String(node.props.size)] ?? 17));
    case "Heading":
      return Math.min(CAP * factor, line(words(node.children), 20, true));
    case "Badge":
      return textWidth(words(node.children), 13) * factor + 20;
    case "Button":
      return textWidth(words(node.children), 15) * factor + 28 + (node.props.icon ? 26 : 0);
    case "Callout":
      return 200;
    case "Drawing":
      // Its own width; a small one still reads a quarter smaller.
      return Math.max(96, Math.min(CAP, (typeof node.props.width === "number" ? node.props.width : 320) * 0.75));
    case "Icon":
      return 24;
    case "Slider":
    case "TextField":
    case "NumberField":
    case "Select":
    case "Segmented":
    case "Switch":
    case "Checkbox":
      return 160;
    default:
      return LIST_LIKE.has(node.type) ? CAP : Math.max(inner(), 72);
  }
}

/** A `File` alone in a cell: a link of its path, never a card. */
export function cellFile(nodes: readonly UiNode[] | undefined): UiElement | null {
  const content = (nodes ?? []).filter((n) => n.kind !== "text" || n.text.trim());
  const only = content[0];
  return content.length === 1 && only!.kind === "element" && only!.type === "File" && typeof only!.props.path === "string" && only!.props.path.trim() ? (only as UiElement) : null;
}
/** `src/routes.ts:12`. */
export function fileLabel(node: UiElement): string {
  const line = Number(node.props.line);
  return `${String(node.props.path).trim()}${line > 0 ? `:${line}` : ""}`;
}

/** What a line can break between: words, and the parts of a long path. */
const pieces = (text: string) => text.split(/\s+/).flatMap((w) => (w.length > 16 ? w.split(/(?<=\/)/) : [w]));
/** A file's name longer than this gives way before the table does. */
const NAME = 150;
/** A badge's own edge, and the width it keeps to one line: a longer one wraps between its words. */
const BADGE_EDGE = 22;
const BADGE_LINE = 96;

/** A cell on one line (`body`), and the widest thing in it that does not break (`word`). `nodes`: what it holds, when that is more than text. */
export function cellNeed(text: string, nodes: readonly UiNode[] | undefined, size: number, bold: boolean, factor: number): { body: number; word: number } {
  const plain = { body: textWidth(text, size, bold), word: Math.max(0, ...pieces(text).map((w) => textWidth(w, size, bold))) };
  const file = cellFile(nodes);
  // The path gives up its folders, from the start; its name stays.
  if (file) return { body: textWidth(text, size, bold) * factor, word: Math.min(NAME, textWidth(text.includes("/") ? `…${text.slice(text.lastIndexOf("/"))}` : text, size, bold)) * factor };
  const badges = (nodes ?? []).flatMap((n) => (n.kind === "element" && n.type === "Badge" ? [words(n.children) || String(n.props.label ?? "")] : []));
  if (!badges.length) return { body: plain.body * factor, word: plain.word * factor };
  const badge = (b: string) => textWidth(b, 13, true) + BADGE_EDGE / factor;
  const widths = badges.map(badge);
  const inside = badges.reduce((sum, b) => sum + textWidth(b, size, bold), 0);
  return { body: (Math.max(0, plain.body - inside) + widths.reduce((a, b) => a + b, 0)) * factor, word: Math.max(plain.word, ...widths.map((w) => Math.min(BADGE_LINE, w)), ...badges.flatMap((b) => b.split(" ").map(badge))) * factor };
}

const GAP_LEAST = 8;
/** `textWidth` leaves room; a figure is digits and one short word, where it leaves too much. */
const SNUG = 0.95;
/** Cards the eye takes in as one set. */
const FEW = 5;

export interface CellLayout {
  columns: number;
  width: number;
  gap: number;
  /** One value size for every `Stat` of the row. */
  statSize: (typeof STAT_SIZES)[number];
}

/**
 * Columns for cells side by side: as many as asked while every cell keeps the width its content needs. Siblings stay
 * equal: a few cards take only columns that fill every row (three are one row or one column), so none is left alone or
 * drawn wider than the others. Figures have no surface to leave a hole in; their last row may end early.
 */
export function fitColumns(cells: readonly UiNode[], width: number, gap: number, asked: number, factor: number, pad = 0, least = GAP_LEAST): CellLayout {
  const stats = cells.flatMap((c) => (c.kind === "element" && c.type === "Stat" ? [String(c.props.value ?? "")] : []));
  const onlyStats = stats.length === cells.length && stats.length > 0;
  const cards = cells.length <= FEW && cells.every((c) => c.kind === "element" && c.type === "Card");
  const at = (columns: number, by = gap) => Math.floor((width - by * (columns - 1)) / columns);
  for (let columns = Math.max(1, Math.min(asked, cells.length || 1)); columns > 1; columns--) {
    if (cards && cells.length % columns) continue;
    // Four figures are two and two, never three and a stray.
    if (onlyStats && columns > 2 && cells.length % columns === 1) continue;
    const cell = at(columns);
    if (onlyStats) {
      const fits = (cell: number) => STAT_SIZES.find((s) => stats.every((v) => statValueWidth(v, s, factor) * SNUG <= cell - pad));
      const size = fits(cell);
      if (size) return { columns, width: cell, gap, statSize: size };
      // Figures side by side compare better than figures far apart.
      const near = at(columns, least);
      const smaller = gap > least ? fits(near) : undefined;
      if (smaller) return { columns, width: near, gap: least, statSize: smaller };
      continue;
    }
    if (cells.every((c) => minWidthOf(c, factor) <= cell)) return { columns, width: cell, gap, statSize: STAT_SIZES[1] };
  }
  return { columns: 1, width, gap, statSize: STAT_SIZES[0] };
}

export interface TableColumnNeed {
  numeric: boolean;
  /** On one line: the widest cell or label, the widest cell alone, and what can't be broken (the longest word). */
  natural: number;
  body: number;
  word: number;
}
export interface TableFit {
  widths: number[];
  gap: number;
  /** Wider than the reply: the table scrolls sideways, its cells on one line and its headings on up to two. */
  scrolls: boolean;
}

/**
 * Shares a table's width. What gives way first says least: headings wrap before any cell does, then words wrap; figures
 * never do. Only when every word stands on its own line and still does not fit does the table scroll.
 */
export function fitTable(columns: readonly TableColumnNeed[], width: number, gap: number, edge = 0): TableFit {
  if (!columns.length) return { widths: [], gap, scrolls: false };
  const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
  const gaps = columns.length - 1;
  const natural = columns.map((c) => Math.ceil(c.natural));
  let room = width - gap * gaps;
  if (sum(natural) <= room) {
    // Columns of words share the spare width and figures sit together at the end; with no words, all share it.
    const texts = columns.filter((c) => !c.numeric).length;
    const spare = Math.floor((room - sum(natural)) / (texts || columns.length));
    return { widths: natural.map((w, i) => (texts && columns[i]!.numeric ? w : w + spare)), gap, scrolls: false };
  }
  const body = columns.map((c) => Math.ceil(Math.max(c.body, c.word)));
  const least = columns.map((c) => Math.ceil(c.numeric ? Math.max(c.body, c.word) : Math.min(Math.max(c.word, 64), Math.max(c.body, c.word))));
  // Columns stand closer before one leaves the screen: a comparison is read whole or not at all.
  if (sum(least) > room) {
    gap = Math.min(gap, Math.floor((width - sum(least)) / Math.max(1, gaps)));
    room = width - gap * gaps;
  }
  if (gap < TIGHT) return scrolling(body, columns, width, edge);
  /** From `from` towards `to`, in proportion to what each still wants. */
  const grow = (from: readonly number[], to: readonly number[]) => {
    const want = to.map((w, i) => Math.max(0, w - from[i]!));
    const share = Math.min(1, (room - sum(from)) / (sum(want) || 1));
    return from.map((w, i) => w + Math.floor(want[i]! * share));
  };
  return { widths: grow(sum(body) <= room ? body : grow(least, body), natural), gap, scrolls: false };
}
/** The closest two columns stand. */
const TIGHT = 12;

/**
 * A table that scrolls, its first column pinned. The screen's edge (`edge` past the table's own) falls inside a column's
 * words and never between two columns, where the table would look complete.
 */
function scrolling(body: readonly number[], columns: readonly TableColumnNeed[], width: number, edge: number): TableFit {
  const widths = body.map((w, i) => Math.min(w, i ? 220 : width * 0.42));
  let best = 20;
  let miss = Infinity;
  let before = widths[0]!;
  for (let i = 1; i < widths.length; i++) {
    // The column's own text: figures and their heading stand at its end.
    const words = columns[i]!.numeric ? Math.min(widths[i]!, columns[i]!.body) : widths[i]!;
    const start = widths[i]! - words;
    for (const into of [0.5, 0.35, 0.65]) {
      const gap = (width + edge - before - (columns[i]!.numeric ? start : 0) - words * into) / i;
      if (gap >= TIGHT && gap <= 44 && Math.abs(gap - 20) < miss) [best, miss] = [gap, Math.abs(gap - 20)];
    }
    before += widths[i]!;
  }
  return { widths, gap: Math.round(best), scrolls: true };
}

export const PROJECT_TYPES: ReadonlySet<string> = new Set(["File", "Diff", "Commit", "Pr", "Task", "Note", "Thread", "Terminal"]);
export const isProject = (node: UiNode): node is UiElement => node.kind === "element" && PROJECT_TYPES.has(node.type);
const isDetails = (node: UiNode): node is UiElement => node.kind === "element" && node.type === "Details";

export type Arranged =
  | { kind: "node"; id: string; node: UiNode }
  /** Project rows next to each other: one grouped list. */
  | { kind: "rows"; id: string; nodes: UiElement[] }
  /** Disclosures next to each other: one list with hairlines. */
  | { kind: "details"; id: string; nodes: UiElement[] };

/** Siblings as the column draws them: blank text dropped, neighbours of one list kind joined. */
export function arrange(nodes: readonly UiNode[]): Arranged[] {
  const out: Arranged[] = [];
  for (const node of nodes) {
    if (node.kind === "text" && !node.text.trim()) continue;
    const kind = isProject(node) ? "rows" : isDetails(node) ? "details" : null;
    const last = out[out.length - 1];
    if (kind && last?.kind === kind) last.nodes.push(node as UiElement);
    else if (kind) out.push({ kind, id: node.id, nodes: [node as UiElement] });
    else out.push({ kind: "node", id: node.id, node });
  }
  return out;
}

/** One-line controls stand one under another as rows, each with a 48 pt target of its own: that is their space. */
const PROSE = new Set(["Text", "List", "rows"]);
const CONTROL_ROW = new Set(["Switch", "Checkbox", "Select"]);
const typeOf = (item: Arranged | undefined) => (item?.kind === "node" && item.node.kind === "element" ? item.node.type : item?.kind);
const elementOf = (item: Arranged | undefined) => (item?.kind === "node" && item.node.kind === "element" ? item.node : null);
const isLead = (item: Arranged | undefined) => { const el = elementOf(item); return el?.type === "Text" && el.props.muted !== true && ["medium", "semibold", "bold"].includes(String(el.props.weight)); };
const each = (el: UiElement, type: string) => { const drawn = el.children.filter((c) => c.kind !== "text" || c.text.trim()); return drawn.length > 0 && drawn.every((c) => c.kind === "element" && c.type === type) ? drawn.length : 0; };
/** A row of badges. */
export const isFactsNode = (el: UiElement) => el.type === "Stack" && el.props.direction === "row" && each(el, "Badge") > 0;
const isFacts = (item: Arranged | undefined) => { const el = elementOf(item); return !!el && isFactsNode(el); };
const isBox = (item: Arranged | undefined) => { const el = elementOf(item); return !!el && (el.type === "Card" || el.type === "Callout" || ((el.type === "Grid" || (el.type === "Stack" && el.props.direction === "row")) && each(el, "Stat") > 1)); };
/** The space above an item: a heading keeps to what it introduces, a caption to what it explains. */
export function spaceAbove(prev: Arranged | undefined, item: Arranged, gap: number): number {
  if (!prev) return 0;
  const before = typeOf(prev);
  const type = typeOf(item);
  if (type === "Heading") return Math.max(gap, Math.round(gap * 1.6));
  if (before === "Heading") return Math.min(gap, PROSE.has(type ?? "") ? 6 : 12);
  // A line set heavier than the rest names what follows it.
  if (isLead(prev) && type === "Text") return 2;
  // A row of facts belongs to the words above it; figures and cards stand together.
  if (isFacts(item) || isFacts(prev)) return Math.min(gap, 14);
  if (isBox(prev) && isBox(item)) return Math.min(gap, 12);
  if (CONTROL_ROW.has(type ?? "")) return CONTROL_ROW.has(before ?? "") ? 0 : Math.min(gap, 12);
  if (item.kind === "node" && item.node.kind === "element" && type === "Text" && item.node.props.muted === true && before !== "Text") return Math.min(gap, 10);
  return gap;
}

/** An `Item` that opens with a project row, and the note after it. Null when it starts with anything else. */
export function rowWithNote(item: UiNode): { row: UiElement; note: UiNode[] } | null {
  if (item.kind !== "element" || item.type !== "Item") return isProject(item) ? { row: item, note: [] } : null;
  const content = item.children.filter((c) => c.kind !== "text" || c.text.trim());
  const first = content[0];
  return first && isProject(first) ? { row: first, note: content.slice(1) } : null;
}
