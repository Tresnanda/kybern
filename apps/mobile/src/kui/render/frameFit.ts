// The phone's own decisions about a `Frame` (what a style may say is the shared `frame.ts`): how large a mockup stands in a
// reply, when several are a strip, how it lies in the full-screen viewer and which drag does what there, what stands in for
// glass on Android, and what one canvas may cost. Pure: numbers in, numbers out.
//
// A canvas is laid out at its own size and scaled as one picture (a transform), so its words break where they break at full
// size, whatever the reply's width, the reader's text size or the zoom.
import type { UiElement, UiNode } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { colorText, lightness, readColor } from "../../../../../packages/kybern-client/src/ui/frameColor.ts";
import { frameCanvas, frameScale, frameStyle, groundOf, type FrameStyle } from "../../../../../packages/kybern-client/src/ui/frame.ts";

export type FrameCanvas = ReturnType<typeof frameCanvas>;
export interface Size {
  width: number;
  height: number;
}

/** A phone's edge and a window's bar, in canvas px; the desktop's. */
export const BEZEL = 9;
export const BAR = 38;
/** Room around a canvas for the ring of a chosen one. It is there for all, so choosing moves nothing. */
export const RING = 5;

/** The canvas with what Kybern draws around it, in canvas px. A bare canvas without a height is as tall as what is on it. */
export function deviceSize({ device, width, height }: FrameCanvas): { width: number; height?: number } {
  const edge = device === "phone" ? BEZEL * 2 : 0;
  return { width: width + edge, ...(height === undefined ? {} : { height: height + (device === "window" ? BAR : edge) }) };
}

/** The tallest one mockup stands in a reply: two thirds of the screen, so the words around it stay in sight. */
export const tallest = (screen: number) => Math.min(640, Math.max(screen * 0.68, Math.min(440, screen * 0.85)));
export const fitFrame = (canvas: FrameCanvas, width: number, tall: number) => frameScale(deviceSize(canvas), Math.max(80, width - RING * 2), tall);

// ---- Several side by side ---------------------------------------------------------------------------------------------

/** The one canvas a cell of a row is about: the cell itself, or what a stack or card holds besides words and buttons. */
export function frameOf(node: UiNode, depth = 0): UiElement | null {
  if (node.kind !== "element") return null;
  if (node.type === "Frame") return node;
  if (depth > 2) return null;
  const inside = node.children.map((child) => frameOf(child, depth + 1)).filter((f) => f !== null);
  return inside.length === 1 ? inside[0]! : null;
}

/** Under this a phone's words are too small to compare; then they take turns. */
const LEAST = 200;
const GAP = 16;
const PEEK = { least: 16, most: 32 };
export type FrameSet =
  | { kind: "row" | "strip"; /** Each cell's width. */ page: number; gap: number; tall: number; /** How many stand whole at once. */ whole: number }
  | { kind: "stack" };
/**
 * Phones side by side: a row where each is large enough, else a strip that shows one at a time (on a tablet as many as fit) with a slice of the next.
 * Wide mockups go one under another, each as wide as the reply. `count`: how many are coming, where the block says so.
 */
export function frameSet(canvases: readonly FrameCanvas[], width: number, screen: number, count = canvases.length): FrameSet {
  if (canvases.some((c) => c.height === undefined || c.height <= c.width)) return { kind: "stack" };
  const n = Math.max(count, canvases.length);
  const across = (width - GAP * (n - 1)) / n;
  if (across >= LEAST) return { kind: "row", page: across, gap: GAP, tall: tallest(screen), whole: n };
  // A strip's mockup may stand a little taller than one alone: its width has to leave just the slice.
  const tall = Math.max(tallest(screen), screen * 0.78);
  const room = width - 24;
  const wide = (most: number) => Math.max(...canvases.map((c) => deviceSize(c).width * fitFrame(c, most, tall))) + RING * 2;
  const alone = wide(room - GAP);
  if (alone * n + GAP * (n - 1) <= width) return { kind: "row", page: across, gap: GAP, tall, whole: n };
  const whole = Math.max(1, Math.min(Math.ceil(room / (alone + GAP)), Math.floor(room / (LEAST + GAP))));
  const page = whole === 1 ? alone : wide(room / whole - GAP);
  const peek = Math.min(PEEK.most, Math.max(PEEK.least, width - whole * (page + GAP)));
  return { kind: "strip", page, gap: Math.max(GAP, (width - peek) / whole - page), tall, whole };
}
/** Where each page of the strip rests; the last ones share the end. */
export function stripStops(count: number, page: number, gap: number, width: number): number[] {
  const end = Math.max(0, count * page + (count - 1) * gap - width);
  return Array.from({ length: count }, (_, i) => Math.min(end, i * (page + gap)));
}

// ---- The viewer -------------------------------------------------------------------------------------------------------

/** How much of its size a canvas is opened at: whole and no larger than life. One longer than any phone (a page) fills the width instead, and scrolls. */
export function openScale(size: Size, room: Size): number {
  const wide = Math.min(1, room.width / size.width);
  return size.height > size.width * 2.4 ? wide : Math.min(wide, room.height / size.height);
}
/** How far it may be zoomed: until its words are half as large again as life. */
export const mostZoom = (scale: number) => Math.max(2.5, 1.5 / scale);

/** How far the middle of something `size` long may lie off the middle of `room` along one axis. */
export function reach(size: number, room: number): number {
  "worklet";
  return Math.max(0, (size - room) / 2);
}
/** Where the picture's middle goes, so that the point under the fingers stays under them. Both points are off the room's middle. */
export function zoomedAt(offset: number, from: number, to: number, ratio: number): number {
  "worklet";
  return to - (from - offset) * ratio;
}

export const TAKE = 8;
/**
 * What a one-finger drag in the viewer does. `wait`: too short to tell. `pan`: the picture moves. `close`: it follows the finger
 * down and away. `leave`: a list on the canvas scrolls. `listTop`: how far the list under the finger is scrolled, -1 for no list.
 */
export function dragIntent(dx: number, dy: number, at: { zoomed: boolean; top: boolean; tall: boolean; listTop: number }): "wait" | "pan" | "close" | "leave" {
  "worklet";
  if (Math.abs(dx) < TAKE && Math.abs(dy) < TAKE) return "wait";
  if (at.zoomed) return "pan";
  const down = dy > 0 && dy > Math.abs(dx);
  if (at.listTop >= 0) return down && at.listTop < 1 && at.top ? "close" : "leave";
  if (down && at.top) return "close";
  return at.tall && Math.abs(dy) > Math.abs(dx) ? "pan" : "leave";
}

// ---- Glass without a blur ----------------------------------------------------------------------------------------------

/**
 * What frosted glass is filled with where nothing blurs behind it: the colour the tint and the ground make together, nearly solid,
 * so words over moving content stay legible. Glass as light as its own words goes the other way.
 */
export function frostless(fill: string | undefined, ground: string, ink: string): string {
  const tint = readColor(fill) ?? ([255, 255, 255, 0] as const), under = readColor(ground) ?? ([255, 255, 255, 1] as const);
  const over = (a: number) => [0, 1, 2].map((i) => tint[i]! * a + under[i]! * (1 - a)) as [number, number, number];
  const words = lightness(readColor(ink) ?? [0, 0, 0, 1]);
  let [r, g, b] = over(tint[3]);
  if (Math.abs(lightness([r, g, b, 1]) - words) < 0.35) {
    const away = words > 0.5 ? 0 : 255;
    [r, g, b] = [r, g, b].map((v) => v * 0.35 + away * 0.65) as [number, number, number];
  }
  return colorText([r, g, b, Math.max(0.97, tint[3])]);
}

// ---- What one canvas may cost --------------------------------------------------------------------------------------------

/** A phone draws an `svg` into a bitmap as large as its box: this many canvas px in one, and in a canvas. */
const SVG_ONE = 330_000, SVG_ALL = 1_000_000;
const MOST = { shadows: 64, lists: 8, photos: 24 };
export interface FrameLimits {
  /** Boxes that go without their soft shadows, lists that stay still, pictures left empty. */
  without: ReadonlySet<string>;
  /** The share of its size an `svg` is rastered at; 0: not drawn. */
  raster: ReadonlyMap<string, number>;
}
const FREE: FrameLimits = Object.freeze({ without: new Set<string>(), raster: new Map<string, number>() });

/** Counted once a canvas changes. Nothing over the limits (nearly always): the same object, so nothing redraws. */
export function frameLimits(root: UiElement, canvas: FrameCanvas): FrameLimits {
  const without = new Set<string>(), raster = new Map<string, number>();
  let shadows = 0, lists = 0, photos = 0, painted = 0;
  const whole = canvas.width * (canvas.height ?? canvas.width);
  const px = (v: unknown, of: number) => (typeof v === "number" ? v : of);
  const walk = (nodes: readonly UiNode[]) => {
    for (const node of nodes) {
      if (node.kind !== "element") continue;
      const style = frameStyle(node.props.style);
      const soft = style.shadows.filter((s) => s.blur > 0).length;
      if (soft && (shadows += soft) > MOST.shadows) without.add(node.id);
      if (scrolls(style) && ++lists > MOST.lists) without.add(node.id);
      if (node.type === "FrameImage" && ++photos > MOST.photos) without.add(node.id);
      if (node.type === "FrameSvg") {
        const area = typeof style.box.width === "number" || typeof style.box.height === "number" ? px(style.box.width, canvas.width) * px(style.box.height, canvas.width) : whole;
        const share = Math.min(1, Math.sqrt(SVG_ONE / Math.max(1, area)));
        painted += area * share * share;
        if (painted > SVG_ALL) raster.set(node.id, 0);
        else if (share < 1) raster.set(node.id, share);
      }
      walk(node.children);
    }
  };
  walk(root.children);
  return without.size || raster.size ? { without, raster } : FREE;
}
export const scrolls = ({ box }: FrameStyle): "x" | "y" | null => (box.overflowX === "scroll" && box.overflowY !== "scroll" ? "x" : box.overflow === "scroll" || box.overflowY === "scroll" ? "y" : null);

// ---- The canvas's ground -------------------------------------------------------------------------------------------------

/** What the canvas is filled with: its own style, else its only box's, so a page that ends early goes on to the bottom edge. The desktop's rule. */
export function canvasGround(node: UiElement): { own: FrameStyle; ground: string; fills: boolean; light: boolean } {
  const own = frameStyle(node.props.style), only = node.children.length === 1 ? node.children[0]! : null;
  const inner = only?.kind === "element" && only.type === "FrameBox" ? frameStyle(only.props.style) : null;
  const ground = groundOf(own) ?? (inner && groundOf(inner)) ?? "#ffffff";
  return { own, ground, fills: !!inner && inner.box.height === undefined && inner.box.position !== "absolute", light: lightness(readColor(ground) ?? [255, 255, 255, 1]) > 0.5 };
}
