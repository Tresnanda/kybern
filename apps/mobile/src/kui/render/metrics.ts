// Pure layout decisions for blocks: how wide text will be, how many columns fit, how a table shares its width, which
// neighbours join into one list. Widths are added up from Inter's own (a little wider than SF, so they err on the
// side of room), known before the first frame: nothing measures itself and then jumps.
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";

/** Inter's advance widths in hundredths of an em, from the space to `~`; digits are the tabular ones figures use. */
const ADVANCE = [
  28, 29, 47, 63, 64, 98, 64, 30, 36, 36, 50, 66, 29, 46, 29, 36, 65, 65, 65, 65, 65, 65, 65, 65, 65, 65, 29, 30, 66, 66, 66, 51,
  97, 69, 65, 73, 72, 60, 59, 75, 74, 27, 57, 67, 57, 90, 75, 76, 64, 76, 64, 64, 65, 74, 69, 99, 68, 68, 63, 36, 36, 36, 47, 46,
  32, 56, 61, 57, 61, 58, 37, 61, 59, 24, 24, 55, 24, 88, 59, 60, 61, 61, 38, 53, 33, 59, 56, 82, 55, 56, 55, 43, 33, 43, 66,
];
/** The wide ones past ASCII: dashes, an ellipsis, signs, arrows. The rest of the Latin letters are as wide as an `n`. */
const WIDE: Record<string, number> = { "—": 1, "…": 0.87, "→": 0.96, "←": 0.96, "−": 0.67, "×": 0.67, "€": 0.67, "°": 0.46, "·": 0.29, "“": 0.44, "”": 0.44, "‘": 0.27, "’": 0.27, "\u00a0": 0.28 };
function charWidth(c: string): number {
  const code = c.codePointAt(0)!;
  if (code >= 32 && code < 127) return ADVANCE[code - 32]! / 100;
  if (WIDE[c]) return WIDE[c];
  // Joiners and variation marks take no room; half a flag is half an emoji; Chinese, Japanese and Korean fill the em.
  if (code === 0x200d || code === 0xfe0f || (code >= 0x300 && code < 0x370)) return 0;
  if (code >= 0x1f1e6 && code <= 0x1f1ff) return 0.7;
  return code >= 0x1f000 ? 1.3 : code >= 0x2600 ? 1.2 : 0.62;
}
/** What a line may measure past its letters' sum: kerning, rounding to whole pixels, a hair of tracking. */
const SLACK = 1.02;
/** A line of text at `size` points, unwrapped. */
export function textWidth(text: string, size: number, bold = false): number {
  let em = 0;
  for (const c of text) em += charWidth(c);
  return em * size * (bold ? 1.04 : 1) * SLACK;
}

/** Past this a word is an address or an identifier: it may break, and never decides how wide its holder is. */
const LONGEST = 24;
/** What a line can break at; a no-break space is not. */
const BREAK = /[ \t\n]+/;
const wordsOf = (text: string) => text.split(BREAK).filter(Boolean);
/** A flag or a picture that opens a text stays with its first word. */
export const keepMark = (text: string) => text.replace(/^((?:[\u{1F1E6}-\u{1F1FF}]{2}|[\u{1F000}-\u{1FAFF}\u2600-\u27BF][\uFE0F\u200D]*)+)[ ]+(?=\S)/u, "$1\u00a0");
/** The widest word of a text: what a column has to hold, because a word never breaks. */
export function wordWidth(text: string, size: number, bold = false): number {
  return Math.max(0, ...wordsOf(text).map((w) => (w.length > LONGEST ? 0 : textWidth(w, size, bold))));
}
/** How many lines a text takes in `width`, broken between words. */
export function linesOf(text: string, size: number, bold: boolean, width: number, factor: number): number {
  let lines = 0;
  let at = Infinity;
  for (const w of wordsOf(text)) {
    const wide = textWidth(w, size, bold) * factor;
    if (at + 0.28 * size * factor + wide <= width) at += 0.28 * size * factor + wide;
    else {
      lines += Math.max(1, Math.ceil(wide / Math.max(1, width)));
      at = wide % Math.max(1, width) || wide;
    }
  }
  return lines;
}
/** The widest a control is easy to use at. */
export const CONTROL_MAX = 480;
/** The least between two controls side by side: one ends with its value, the next begins with its name. */
export const CONTROL_GAP = 28;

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

const textProp = (node: UiElement, key: string) => { const v = node.props[key]; return typeof v === "string" || typeof v === "number" ? String(v) : ""; };
/** What a `Stat` shows, as written. */
const figureOf = (node: UiElement) => ({ value: textProp(node, "value") || words(node.children), label: textProp(node, "label") || textProp(node, "title"), hint: textProp(node, "hint"), delta: textProp(node, "delta") });
/** A label or a hint under a figure takes two lines at most; past that the figures want another form. */
const FIGURE_LINES = 2;
function figureFits(node: UiElement, size: number, width: number, factor: number): boolean {
  const { value, label, hint, delta } = figureOf(node);
  const small = (text: string) => wordWidth(text, 13) * factor <= width && linesOf(text, 13, false, width, factor) <= FIGURE_LINES;
  return statValueWidth(value, size, factor) <= width && small(label) && small(hint) && (delta ? textWidth(delta, 13, true) * factor + 16 : 0) <= width;
}
/** The largest size a figure on its own can have without breaking. */
export const soloStatSize = (value: string, width: number, factor: number) => [...STAT_SIZES, 17].find((s) => statValueWidth(value, s, factor) <= width) ?? 17;
/** Figures one under another are rows, the label leading and the value trailing. One size for all; null when a value is too long for that. */
const ROW_SIZES = [22, 20, 17] as const;
export function statRowSize(stats: readonly UiElement[], width: number, factor: number): number | null {
  return ROW_SIZES.find((size) => stats.every((s) => {
    const { value, label } = figureOf(s);
    const room = width - 12 - statValueWidth(value, size, factor);
    return room >= wordWidth(label, 15) * factor && room > 0 && linesOf(label, 15, false, room, factor) <= FIGURE_LINES;
  })) ?? null;
}

/** A card's icon tile, the space after it, and the selection mark with the space before it. */
export const CARD = { tile: 36, gap: 12, mark: 20, markGap: 8, pad: 14 } as const;
/** `beside`: the icon leads the words. `above`: the icon stands over them, the mark at the other end of its row. */
export type CardHead = "beside" | "above";
export const isPress = (node: UiNode) => node.kind === "element" && node.type === "Card" && !!node.props.onClick;
/** Whether one of a set can be chosen: then every card of it keeps the room for the mark, chosen or not. */
export const isPickable = (cards: readonly UiNode[]) => cards.some((c) => isPress(c) && (c as UiElement).props.selected !== undefined);
const cardWords = (node: UiElement) => ({ title: textProp(node, "title"), subtitle: textProp(node, "subtitle"), icon: !!textProp(node, "icon") });

/** Lines a card's title and subtitle take in one of its two forms; null when a word of them would break. */
export function cardLines(node: UiElement, head: CardHead, inner: number, factor: number, marks: boolean): { title: number; subtitle: number } | null {
  const { title, subtitle, icon } = cardWords(node);
  const mark = marks ? CARD.mark + CARD.markGap : 0;
  const room = head === "above" ? inner : inner - (icon ? CARD.tile + CARD.gap : 0) - mark;
  if (head === "above" && inner < CARD.tile + mark) return null;
  if (wordWidth(title, 15, true) * factor > room || wordWidth(subtitle, 13) * factor > room) return null;
  return { title: linesOf(title, 15, true, room, factor), subtitle: linesOf(subtitle, 13, false, room, factor) };
}

/**
 * The one form every card of a set takes at `inner` points between its edges, or null when the set needs wider cards.
 * Beside others a card is a short thing: the icon goes above before its words are squeezed, and the columns go before a
 * title takes three lines.
 */
export function cardHead(cards: readonly UiElement[], inner: number, factor: number, marks: boolean, alone: boolean): CardHead | null {
  const within = (head: CardHead, titles: number, subtitles: number) =>
    cards.every((c) => { const l = cardLines(c, head, inner, factor, marks); return !!l && l.title <= titles && l.subtitle <= subtitles; });
  if (alone) return within("beside", Infinity, Infinity) || !within("above", Infinity, Infinity) ? "beside" : "above";
  const pictured = cards.every((c) => cardWords(c).icon);
  if (within("beside", 1, 1)) return "beside";
  if (pictured && within("above", 2, 3)) return "above";
  return within("beside", 2, 3) ? "beside" : null;
}
/** A sketch beside a card's title: large enough to tell three layouts apart. */
export const SKETCH = 148;
/** A card that is one figure (or one small drawing) and at most two texts or badges, which can stand side by side. */
export function besideFigure(node: UiElement): { figure: UiElement; words: UiNode[] } | null {
  const parts = node.children.filter((c) => c.kind !== "text" || c.text.trim());
  const texts = parts.filter((c) => c.kind === "element" && (c.type === "Text" || c.type === "Badge"));
  const [figure, ...more] = parts.filter((c) => !texts.includes(c));
  if (figure?.kind !== "element" || more.length || texts.length > 2) return null;
  return figure.type === "Stat" || (figure.type === "Drawing" && Number(figure.props.width ?? 320) <= 240) ? { figure, words: texts } : null;
}
/** Whether every card of a list has its figure at the end of its title's line, so the figures read down one edge. */
export function figuresBeside(cards: readonly UiElement[], inner: number, factor: number, marks: boolean): boolean {
  return cards.every((card) => {
    const beside = textProp(card, "title") ? besideFigure(card) : null;
    if (!beside) return false;
    const { value, label } = figureOf(beside.figure);
    const figure = beside.figure.type === "Drawing" ? SKETCH : Math.max(statValueWidth(value, 24, factor), textWidth(label, 13) * factor);
    const lines = cardLines(card, "beside", inner - figure - CARD.gap, factor, marks);
    return !!lines && lines.title <= 2 && lines.subtitle <= 3;
  });
}
/** The value size when every card of a list is one figure and nothing else: such a card is a row. */
export function figureCards(cards: readonly UiElement[], inner: number, factor: number): number | null {
  const stats = cards.flatMap((card) => { const parts = card.children.filter((c) => c.kind !== "text" || c.text.trim()); const only = parts[0]; const { title, icon } = cardWords(card); return !title && !icon && parts.length === 1 && only?.kind === "element" && only.type === "Stat" ? [only] : []; });
  return stats.length === cards.length ? statRowSize(stats, inner, factor) : null;
}
/** What a card's edge and padding take. `flat`: a plain card that is a section of a sheet or of another card. */
export const cardEdge = (node: UiElement, flat: boolean) => (isPress(node) ? CARD.pad * 2 + 2 : flat ? 0 : 34);

const labelText = (node: UiElement) => textProp(node, "label") || words(node.children);
const optionLabels = (node: UiElement) => (Array.isArray(node.props.options) ? node.props.options.slice(0, 40).map((o) => (o && typeof o === "object" && !Array.isArray(o) ? String((o as Record<string, unknown>).label ?? (o as Record<string, unknown>).value ?? "") : String(o))) : []);
const CONTROLS = new Set(["Slider", "Switch", "Checkbox", "Select", "Segmented", "TextField", "NumberField"]);
/** A menu with no label is a pill as wide as its value; every other control has a line to fill. */
export const isControl = (node: UiNode): boolean => node.kind === "element" && CONTROLS.has(node.type) && !(node.type === "Select" && !textProp(node, "label"));
/** The width a control needs with its label and its value on one line. */
function controlNeed(node: UiElement, factor: number): number {
  const label = textWidth(labelText(node), 16) * factor;
  const widest = Math.max(0, ...optionLabels(node).map((o) => textWidth(o, 16))) * factor;
  switch (node.type) {
    case "Switch":
      return label + 64;
    case "Checkbox":
      return label + 34;
    case "Select":
      return (label ? label + 12 : 28) + widest + 19;
    case "Segmented":
      return optionLabels(node).reduce((sum, o) => sum + textWidth(o, 13, true) * factor + 20, 6);
    case "NumberField":
      return Math.max(STEPPER, label);
    case "Slider":
      return label + 12 + textWidth(textProp(node, "format").replace(/\{(value)?\}/, String(node.props.max ?? 100)) || String(node.props.max ?? 100), 15) * factor;
    default:
      return label;
  }
}
/** Two buttons and the number between them. */
export const STEPPER = 180;

/** Text longer than this is prose: it wraps well at `PROSE_MIN`. Shorter text should stay on one line. */
const PROSE_CHARS = 34;
const PROSE_MIN = 150;
const CAP = 240;
const TEXT_SIZE: Record<string, number> = { sm: 15, md: 17, lg: 20 };
const LIST_LIKE = new Set(["Chart", "Table", "Choice", "Steps", "Tabs", "Code", "File", "Diff", "Commit", "Pr", "Task", "Note", "Thread", "Terminal"]);

/** The narrowest a node can be drawn without its content breaking badly. `factor`: the reader's text size. */
export function minWidthOf(node: UiNode, factor: number): number {
  const line = (text: string, size: number, bold = false) =>
    text.length > PROSE_CHARS ? Math.max(PROSE_MIN * Math.min(factor, 1.4), wordWidth(text, size, bold) * factor) : textWidth(text, size, bold) * factor;
  if (node.kind === "text") return Math.min(CAP * factor, line(node.text.replace(/\s+/g, " ").trim(), 17));
  if (node.kind === "error") return PROSE_MIN;
  const inner = () => node.children.reduce((most, child) => Math.max(most, minWidthOf(child, factor)), 0);
  switch (node.type) {
    case "Card": {
      // Its words in the narrower of its two forms.
      const { title, subtitle, icon } = cardWords(node);
      const own = Math.max(wordWidth(title, 15, true), wordWidth(subtitle, 13)) * factor;
      return cardEdge(node, false) + Math.max(inner(), own, icon ? CARD.tile + (isPickable([node]) ? CARD.markGap + CARD.mark : 0) : 0);
    }
    case "Stat": {
      const { value, label, hint } = figureOf(node);
      return Math.max(statValueWidth(value, STAT_SIZES[1], factor), wordWidth(label, 13) * factor, wordWidth(hint, 13) * factor);
    }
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
    case "Frame":
      // What is on a canvas scales with it; under this its words are too small to read beside other things.
      return CAP;
    case "QrCode":
      // A camera reads it from a hand away; one that holds more needs more.
      return String(node.props.value ?? "").length > 100 ? CAP : 160;
    case "Gallery":
      // A comparison brings the switch between its two views.
      return node.props.compare ? CAP : Math.max(inner(), 72);
    case "Slider":
    case "TextField":
    case "NumberField":
    case "Select":
    case "Segmented":
    case "Switch":
    case "Checkbox":
      return Math.max(160, Math.min(CAP * Math.min(factor, 1.2), controlNeed(node, factor)));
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

/** What a line can break between: words, and the parts of a long path or a long hyphenated word. */
const pieces = (text: string) => text.split(BREAK).flatMap((w) => (w.length > 16 ? w.split(/(?<=[/-])/) : [w]));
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
/** Cards the eye takes in as one set. */
const FEW = 5;

export interface CellLayout {
  columns: number;
  width: number;
  gap: number;
  /** One value size for every `Stat` of the row. */
  statSize: number;
  /** Figures one under another, as rows. */
  statRows?: boolean;
  /** The form of a set of cards. */
  head?: CardHead;
}

/**
 * Columns for cells side by side: as many as asked while every cell keeps the width its content needs. Siblings stay
 * equal and none is left alone under the others: the last row may end early, but never with one of them. Cards stand
 * closer, then put their icon above their words, before a column goes. `flat`: plain cards here
 * are sections, with no edge of their own.
 */
export function fitColumns(cells: readonly UiNode[], width: number, gap: number, asked: number, factor: number, flat = false, least = GAP_LEAST): CellLayout {
  const elements = cells.filter((c): c is UiElement => c.kind === "element");
  const only = (type: string) => cells.length > 0 && elements.length === cells.length && elements.every((c) => c.type === type);
  const [onlyStats, onlyCards] = [only("Stat"), only("Card")];
  const marks = isPickable(cells);
  const at = (columns: number, by = gap) => Math.floor((width - by * (columns - 1)) / columns);
  for (let columns = Math.max(1, Math.min(asked, cells.length || 1)); columns > 1; columns--) {
    // Never one alone under a full row: four are two and two, three are three or a list. Among many cards one may be.
    if ((onlyStats || (onlyCards && (columns > 2 || cells.length <= FEW))) && cells.length % columns === 1) continue;
    // Side by side compares better than far apart: the cells stand closer before one of them goes.
    for (const by of gap > least ? [gap, least] : [gap]) {
      const cell = at(columns, by);
      if (onlyStats) {
        const size = STAT_SIZES.find((s) => elements.every((e) => figureFits(e, s, cell, factor)));
        if (size) return { columns, width: cell, gap: by, statSize: size };
      } else if (onlyCards) {
        const inner = cell - Math.max(...elements.map((c) => cardEdge(c, flat)));
        const head = cardHead(elements, inner, factor, marks, false);
        if (head && elements.every((c) => c.children.every((child) => minWidthOf(child, factor) <= inner))) return { columns, width: cell, gap: by, statSize: STAT_SIZES[1], head };
      } else if (cells.every((c) => minWidthOf(c, factor) <= cell)) return { columns, width: cell, gap: by, statSize: STAT_SIZES[1] };
    }
  }
  const one = { columns: 1, width, gap };
  if (onlyStats && cells.length > 1) {
    const size = statRowSize(elements, width, factor);
    return size ? { ...one, statSize: size, statRows: true } : { ...one, statSize: ROW_SIZES[0] };
  }
  if (onlyCards) return { ...one, statSize: STAT_SIZES[1], head: cardHead(elements, width - Math.max(...elements.map((c) => cardEdge(c, flat))), factor, marks, true) ?? "beside" };
  return { ...one, statSize: STAT_SIZES[0] };
}

/**
 * A row that mixes controls with buttons and words: as many on a line as fit whole, and the controls share what a line
 * has left. A control has its label and its value to show, so it never shrinks: it takes the next line. Null for a row
 * without controls, which wraps by itself.
 */
export function packRow(cells: readonly UiNode[], width: number, gap: number, factor: number): { node: UiNode; width?: number }[][] | null {
  if (!cells.some(isControl)) return null;
  const need = (c: UiNode) => Math.min(width, Math.ceil(c.kind === "element" && CONTROLS.has(c.type) ? Math.max(isControl(c) ? 120 : 0, controlNeed(c, factor)) : minWidthOf(c, factor)));
  const lines: { nodes: UiNode[]; used: number }[] = [];
  for (const node of cells) {
    const wide = need(node);
    const last = lines[lines.length - 1];
    if (last && last.used + gap + wide <= width) (last.nodes.push(node), (last.used += gap + wide));
    else lines.push({ nodes: [node], used: wide });
  }
  return lines.map(({ nodes, used }) => {
    const share = Math.floor((width - used) / Math.max(1, nodes.filter(isControl).length));
    return nodes.map((node) => (isControl(node) ? { node, width: Math.min(Math.max(CONTROL_MAX, need(node)), need(node) + share) } : { node }));
  });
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
const TIGHT = 10;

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
const isStat = (node: UiNode): node is UiElement => node.kind === "element" && node.type === "Stat";
const isDetails = (node: UiNode): node is UiElement => node.kind === "element" && node.type === "Details";

export type Arranged =
  | { kind: "node"; id: string; node: UiNode }
  /** Project rows next to each other: one grouped list. */
  | { kind: "rows"; id: string; nodes: UiElement[] }
  /** Disclosures next to each other: one list with hairlines. */
  | { kind: "details"; id: string; nodes: UiElement[] }
  /** Figures one after another: one strip of them. */
  | { kind: "figures"; id: string; nodes: UiElement[] };

/** Siblings as the column draws them: blank text dropped, neighbours of one list kind joined. */
export function arrange(nodes: readonly UiNode[]): Arranged[] {
  const out: Arranged[] = [];
  for (const node of nodes) {
    if (node.kind === "text" && !node.text.trim()) continue;
    const kind = isProject(node) ? "rows" : isDetails(node) ? "details" : null;
    const last = out[out.length - 1];
    if (isStat(node) && last?.kind === "figures") {
      last.nodes.push(node);
      continue;
    }
    if (isStat(node) && last?.kind === "node" && isStat(last.node)) {
      out[out.length - 1] = { kind: "figures", id: last.id, nodes: [last.node, node] };
      continue;
    }
    if (kind && last?.kind === kind) last.nodes.push(node as UiElement);
    else if (kind) out.push({ kind, id: node.id, nodes: [node as UiElement] });
    else out.push({ kind: "node", id: node.id, node });
  }
  return out;
}

/** A column's parts without its dividers, and which of them has a line above it. A divider parts two things: never the
 *  first or the last, never two in a row, and where the sheet draws a line already it is the same line. */
export function ruled(items: readonly Arranged[]): { items: Arranged[]; lines: boolean[] } {
  const out: Arranged[] = [];
  const lines: boolean[] = [];
  let line = false;
  for (const item of items) {
    if (typeOf(item) === "Divider") line = out.length > 0;
    else {
      out.push(item);
      lines.push(line);
      line = false;
    }
  }
  return { items: out, lines };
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
const isBox = (item: Arranged | undefined) => { const el = elementOf(item); return item?.kind === "figures" || !!el && (el.type === "Card" || el.type === "Callout" || ((el.type === "Grid" || (el.type === "Stack" && el.props.direction === "row")) && each(el, "Stat") > 1)); };
/** Parts of different kinds are different groups: figures, a picture of data, the controls that change it, what to press. */
const GROUPS: Record<string, string> = { Card: "card", Chart: "picture", Drawing: "picture", Image: "picture", Table: "table", Slider: "control", Segmented: "control", TextField: "control", NumberField: "control", Switch: "control", Checkbox: "control", Select: "control", Progress: "level", Meter: "level", Stat: "figure", figures: "figure", Button: "button", Choice: "button", List: "list", rows: "list" };
const groupOf = (item: Arranged | undefined) => {
  const el = elementOf(item);
  if (el && (el.type === "Stack" || el.type === "Grid")) return each(el, "Stat") ? "figure" : each(el, "Button") ? "button" : each(el, "Card") ? "card" : undefined;
  return GROUPS[typeOf(item) ?? ""];
};
/** Between two groups, at least twice what stands within one. */
const GROUP_GAP = 20;
/** A button, or a row of them. */
export const isButtons = (node: UiNode) => node.kind === "element" && (node.type === "Button" || (node.type === "Stack" && node.props.direction === "row" && each(node, "Button") > 0));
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
  const [above, below] = [groupOf(prev), groupOf(item)];
  if (CONTROL_ROW.has(type ?? "")) return CONTROL_ROW.has(before ?? "") ? 0 : Math.min(gap, 12);
  if (above && below && above !== below && gap >= 12) return Math.max(gap, GROUP_GAP);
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
