// How large a drawing and its words are on a phone, decided before the first frame. A drawing shrinks to the reply, and its
// words with it, down to a size that still reads. Where even that would push a word out of the box it names, or past the
// drawing's edge, the drawing stays larger and pans sideways.
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { apply, IDENTITY, safeTransform, transformMatrix, type Matrix } from "./geometry.ts";
import { textWidth } from "./metrics.ts";
import { num, str, textOf } from "./props.ts";

export const LABEL_SIZE = { sm: 12, md: 14, lg: 16 } as const;
export const labelSize = (node: UiElement) => LABEL_SIZE[str(node.props, "size") as keyof typeof LABEL_SIZE] ?? LABEL_SIZE.sm;
export const labelText = (node: UiElement) => textOf(node.children).trim() || str(node.props, "text", "");
/** The smallest a word is drawn, against its own size: 10 points for the usual 12. */
const FLOOR = 10 / 12;
/** Between a word and the edge it must not cross, and between two words on one line, in units. */
const CLEAR = 3;
/** Block code can draw as many shapes as it likes; the first of them decide. */
const MOST = 160;

interface Word { x: number; y: number; width: number; size: number; anchor: string }
interface Box { x: number; y: number; w: number; h: number; round?: boolean }

function collect(nodes: readonly UiNode[], words: Word[], boxes: Box[], at: Matrix): void {
  for (const node of nodes) {
    if (node.kind !== "element") continue;
    if (node.type === "Label" || node.type === "Text") {
      const text = labelText(node);
      if (!text || words.length >= MOST) continue;
      const p = apply(at, { x: num(node.props, "x", 0), y: num(node.props, "y", 0) });
      const size = labelSize(node);
      words.push({ ...p, size, width: textWidth(text, size), anchor: str(node.props, "anchor", "start") });
    } else if (node.type === "Rect") {
      if (boxes.length >= MOST) continue;
      const x = num(node.props, "x", 0), y = num(node.props, "y", 0);
      const a = apply(at, { x, y }), b = apply(at, { x: x + num(node.props, "width", 0), y: y + num(node.props, "height", 0) });
      boxes.push({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });
    } else if (node.type === "Circle") {
      if (boxes.length >= MOST) continue;
      const r = num(node.props, "r", 4);
      const c = apply(at, { x: num(node.props, "cx", num(node.props, "x", 0)), y: num(node.props, "cy", num(node.props, "y", 0)) });
      boxes.push({ x: c.x - r, y: c.y - r, w: r * 2, h: r * 2, round: true });
    } else if (node.children.length) collect(node.children, words, boxes, node.type === "Group" ? transformMatrix(at, safeTransform(str(node.props, "transform", ""))) : at);
  }
}

/** The room a word has from its anchor to what it must stay inside, in units. */
const room = (word: Word, from: number, to: number) => (word.anchor === "middle" ? 2 * Math.min(word.x - from, to - word.x) : word.anchor === "end" ? word.x - from : to - word.x);

const startOf = (word: Word) => word.x - (word.anchor === "middle" ? word.width / 2 : word.anchor === "end" ? word.width : 0);
/** Two lines of words this close, in ems, still read apart. */
const LINE = 0.95;

/** What decides how a drawing is cut. */
export interface DrawingShape {
  /** The most a point of label text may measure, in units: every word then stays in its box and off its neighbours. */
  room: number;
  /** Its boxes, left to right edge. */
  boxes: readonly (readonly [number, number])[];
}
export function drawingShape(nodes: readonly UiNode[], width: number): DrawingShape {
  const words: Word[] = [];
  const boxes: Box[] = [];
  collect(nodes, words, boxes, IDENTITY);
  let most = Infinity;
  const line = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = new Map<number, number>();
  for (const word of words) rows.set(word.y, (rows.get(word.y) ?? 0) + 1);
  for (const [i, word] of line.entries()) {
    // What the author let run over at the drawing's own size is theirs: only what fits there has to fit here.
    const limit = (units: number) => {
      const by = (units - CLEAR) / word.width;
      if (by >= 0.92) most = Math.min(most, Math.max(1, by));
      else if (by > 0) most = Math.min(most, 1);
    };
    limit(room(word, 0, width) + CLEAR);
    let inside: Box | null = null;
    const middle = word.y - word.size * 0.35;
    // The point just inside the word's start, so a word on a box's own edge is in it.
    const probe = word.anchor === "end" ? word.x - 1 : word.anchor === "middle" ? word.x : word.x + 1;
    // A circle holds a word centred at its middle; any other word in it is passing through (an orbit, a ring).
    for (const box of boxes) if (box.round && (word.anchor !== "middle" || Math.hypot(word.x - box.x - box.w / 2, middle - box.y - box.h / 2) > box.w * 0.2)) continue;
    else if (probe >= box.x && probe <= box.x + box.w && middle >= box.y && middle <= box.y + box.h && (!inside || box.w < inside.w)) inside = box;
    if (inside) limit(room(word, inside.x, inside.x + inside.w));
    // What stands to its right on its own line is not to be written over.
    if (word.anchor === "start") for (const box of boxes) if (box !== inside && !box.round && box.x > word.x && middle >= box.y && middle <= box.y + box.h) limit(box.x - word.x);
    // Rows of three and more are an axis or headings: they stay off each other. Any two others may be passing by, in a
    // drawing that moves.
    if (rows.get(word.y)! < 3) continue;
    const from = startOf(word);
    for (let k = i + 1; k < line.length; k++) {
      const next = line[k]!;
      const down = next.y - word.y;
      if (down >= word.size * 2) break;
      // On its own row only the next one can be in the way.
      if (down < 1 && k > i + 1) continue;
      const clear = down < 1 ? (startOf(next) - from - CLEAR) / word.width : startOf(next) < from + word.width && from < startOf(next) + next.width ? down / (LINE * Math.max(word.size, next.size)) : 0;
      if (clear >= 1) most = Math.min(most, clear);
    }
  }
  return { room: most, boxes: boxes.map((b) => [b.x, b.x + b.w] as const) };
}

export interface DrawingFit {
  /** Points to a unit. */
  scale: number;
  /** Units to a point of label text, at the label's own size. */
  text: number;
  /** Wider than its place: it pans. */
  pans: boolean;
}

/** On a wide reply the words grow with the drawing, up to this. */
const LARGE = 1.25;
/** Under this much too wide, the words give a little instead of the drawing starting to pan. */
const NEARLY = 1.06;
/** Whether the edge of the stage falls inside a box, or where no box is near: between two boxes a cut drawing would look
 *  whole. */
const cutShows = (boxes: DrawingShape["boxes"], at: number) => boxes.some(([a, b]) => at > a + 4 && at < b - 4) || !boxes.some(([a, b]) => Math.abs(at - a) < 12 || Math.abs(at - b) < 12);

/** `box`: the room for it, less `pad` on both sides. `most`: the scale its height and its own size allow. */
export function fitDrawing({ width, box, pad = 0, most, room, boxes = [], factor }: { width: number; box: number; pad?: number; most: number; room: number; boxes?: DrawingShape["boxes"]; factor: number }): DrawingFit {
  const fits = Math.min(box / width, most);
  // At this scale the smallest readable word is just as wide as its place allows.
  const needed = FLOOR / room;
  let scale = needed <= fits * NEARLY ? fits : needed;
  const pans = scale * width > box + 0.5;
  if (pans) scale *= [1, 1.04, 1.08, 1.12].find((by) => cutShows(boxes, (box + pad) / (scale * by))) ?? 1;
  const points = Math.max(FLOOR / NEARLY, Math.min(Math.max(factor, Math.min(LARGE, scale)), room * scale));
  return { scale, text: points / scale, pans };
}
