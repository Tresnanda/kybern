// What every Kybern UI renderer can reach (one provider per block, `UiBlockView`), and the block's design words mapped
// onto the Ink tokens: spacing on the September scale, tones on the palette's semantic colours, chart series colours.
import { createContext, useCallback, useContext, useMemo, useState, type PropsWithChildren } from "react";
import { useWindowDimensions } from "react-native";
import type { UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { uiSeriesStep } from "../../../../../packages/kybern-client/src/ui/hues.ts";
import { useTextScale, useTheme, useType, type Colors, type TypeRole } from "../../ui/theme";
import type { UiBlockReplies } from "../../../../../packages/kybern-client/src/ui/replies.ts";
import type { Acted } from "../engine";
import type { UiAction } from "../host";
import type { CardHead } from "./metrics";

export interface UiRenderContext {
  /** Sends a reader event; resolves once the block has answered, with the host actions it asked for. */
  send(handler: string, args: UiJson[]): Promise<Acted>;
  /** The host itself: a `Choice` without a handler replies through it. */
  act(action: UiAction): void;
  /** The thread whose reply holds the block; project rows open through it. Null in the gallery. */
  threadId: string | null;
  /** False in a static capture: controls draw, nothing dispatches. */
  interactive: boolean;
  /** The reader's own choices in this block, by node id (`useKept`). */
  kept: Map<string, unknown>;
  /** Whether the block's latest reply got away. */
  replied(): Promise<boolean>;
  /** The block's source so far: an image loads by itself only when its address is written here (`uiImageAccess`). A
   *  function, so a streaming block does not redraw every node that reads this context. */
  source(): string;
  /** Where there is no thread to read pictures through (the gallery): a fixture's picture as an address, or null. */
  picture?: (src: string) => string | null;
  /** The block's answers, from the conversation: a `Choice` opens settled on its own. Undefined in the gallery. */
  replies?: UiBlockReplies | null;
  /** False when the thread takes no messages (archived, a subagent's): nothing here can reply. */
  canReply: boolean;
}

const fallback: UiRenderContext = { send: () => Promise.resolve([]), threadId: null, act() {}, interactive: false, kept: new Map(), replied: () => Promise.resolve(true), source: () => "", canReply: true };
export const UiContext = createContext<UiRenderContext>(fallback);
export const useUi = () => useContext(UiContext);

/** State the reader owns (an open tab, the step, a chosen row). It lives with the block's session, so a block that
 *  leaves the list and comes back is as it was left. */
export function useKept<T>(id: string, initial: () => T): [T, (value: T) => void] {
  const { kept } = useUi();
  const [value, setValue] = useState<T>(() => (kept.has(id) ? (kept.get(id) as T) : initial()));
  const set = useCallback(
    (next: T) => {
      kept.set(id, next);
      setValue(next);
    },
    [kept, id],
  );
  return [value, set];
}

/** The width a node has to draw in, known before layout: the block's own, less the padding of what holds it. */
const WidthContext = createContext(320);
export const useWidth = () => useContext(WidthContext);
export const Width = ({ value, children }: PropsWithChildren<{ value: number }>) => <WidthContext.Provider value={value}>{children}</WidthContext.Provider>;

/** How much larger than the default the reader's text is, in the app and in the system, up to what `T` allows. */
export function useTextFactor(ceiling = 1.6): number {
  const { fontScale } = useWindowDimensions();
  return useTextScale().textScale * Math.min(ceiling, fontScale);
}

export const TABULAR = { fontVariant: ["tabular-nums" as const] };
/** Figures that line up, for text that may be words: Inter's tabular set also widens the hyphen, and "sit-down" falls apart. */
export const figures = (text: string | undefined) => (text && /\p{L}-\p{L}/u.test(text) ? null : TABULAR);

const OWN_LEADING = { lineHeight: undefined };
/**
 * For text drawn at a size of its own, or that stops growing before the rest. Android scales a line height without
 * that text's limit and by its own curve, so in large text the line and the letters part (descenders clip, a label sits
 * low); the font's own leading fits at every size.
 */
export function useLeading() {
  return useWindowDimensions().fontScale > 1 ? OWN_LEADING : null;
}

/** The widest a paragraph runs, in ems: about 70 characters. On a tablet a line across the whole reply loses the eye. */
const MEASURE = 36;
export function useMeasure(role: TypeRole): number {
  return Math.round(useType()[role].fontSize * useTextFactor() * MEASURE);
}

/** What the node sits on: groups and fields inside a card use the page's surface, so they lift off it. */
const DepthContext = createContext(0);
export const useDepth = () => useContext(DepthContext);
export const Deeper = ({ children }: PropsWithChildren) => <DepthContext.Provider value={useDepth() + 1}>{children}</DepthContext.Provider>;

/** Reading text in the reply's own size, a step smaller inside cards and callouts, and again in a table's cells. */
const BodyContext = createContext<"prose" | "callout" | "subhead">("prose");
export const useBody = () => useContext(BodyContext);
export const Body = BodyContext.Provider;

/** One size for every `Stat` in a row, and the lines its labels need (`fitColumns`). `end`: at the trailing edge.
 *  `rows`: the figures are a list, each with its label leading and its value trailing. */
export const StatContext = createContext<{ size: number; labelLines: number; end?: boolean; rows?: boolean } | null>(null);

/** What the cards of one set share: their form, whether each keeps the room for a selection mark, the points their
 *  titles and subtitles take (so what is under them starts on one line), and `figures`: each has its figure at the end
 *  of its title's line. `rows`: each is one figure and nothing else, a row at this size. */
export const CardSetContext = createContext<{ head: CardHead; marks: boolean; list: boolean; figures: boolean; words: number; rows: number | null } | null>(null);

/** True for `Steps` beside a `Progress`: the segments would say the same thing twice. */
export const CountedContext = createContext(false);

/** The block's spacing words on the September scale (xs 4, sm 8, md 12, lg 20, xl 28). */
export const GAP = { none: 0, xs: 4, sm: 8, md: 12, lg: 20, xl: 28 } as const;
export type GapWord = keyof typeof GAP;
export const GAP_WORDS = Object.keys(GAP) as GapWord[];
/** Between a block's top-level parts. */
export const BLOCK_GAP = 20;

export const TONES = ["neutral", "info", "success", "warning", "danger", "accent"] as const;
export type UiTone = (typeof TONES)[number];
/** Inks for text and strokes: the tones plus the text colours. */
export const INKS = ["ink", "muted", "faint", ...TONES] as const;
export type UiInk = (typeof INKS)[number];

/** Text in a tone: at least 4.5:1 on the page and on the tone's own soft fill, which the palette's green (light) and
 *  red (dark) miss at small sizes. */
export function inkColor(colors: Colors, ink: UiInk, dark: boolean): string {
  switch (ink) {
    case "ink":
      return colors.ink;
    case "muted":
    case "neutral":
      return colors.secondary;
    case "faint":
      return colors.muted;
    case "accent":
    case "info":
      return colors.accent;
    case "success":
      return dark ? colors.positive : "#00752F";
    case "warning":
      return colors.warning;
    case "danger":
      return dark ? "#FF6B66" : colors.negative;
  }
}

/** A tone as a filled or stroked shape (a drawing, a bar, a dot): the hue itself, not its darkened text form, which
 *  reads as mud on white. All are 3:1 or more against the page. */
export function shapeColor(colors: Colors, ink: UiInk, dark: boolean): string {
  switch (ink) {
    case "accent":
    case "info":
      return dark ? "#4A9BF0" : "#257DE0";
    case "success":
      return dark ? "#40C977" : "#1F9254";
    case "warning":
      return dark ? "#F0A83C" : "#C97700";
    case "danger":
      return dark ? "#FA423E" : "#D93A36";
    // The quiet one: axes, tracks, whatever the drawing is not about.
    case "neutral":
      return alpha(colors.ink, 0.24);
    case "muted":
      return alpha(colors.ink, 0.55);
    default:
      return inkColor(colors, ink, dark);
  }
}

/** A tone's quiet fill, for cards, callouts and badges. */
export function softColor(colors: Colors, tone: UiTone): string {
  switch (tone) {
    case "neutral":
      return colors.raised;
    case "info":
    case "accent":
      return colors.accentSoft;
    case "success":
      return alpha(colors.positive, 0.1);
    case "warning":
      return colors.warningSoft;
    case "danger":
      return colors.negativeSoft;
  }
}

/** `#RRGGBB` at an opacity, as `#RRGGBBAA`. */
export function alpha(hex: string, opacity: number): string {
  const base = hex.length === 9 ? hex.slice(0, 7) : hex;
  return `${base}${Math.round(Math.max(0, Math.min(1, opacity)) * 255)
    .toString(16)
    .padStart(2, "0")}`;
}

/** The block's lines and pressed fill, from the ink so they hold on the page, on a group and on a tinted card. */
export function useLines() {
  const { colors, dark } = useTheme();
  return useMemo(() => ({ hair: alpha(colors.ink, dark ? 0.12 : 0.1), pressed: alpha(colors.ink, dark ? 0.08 : 0.06), track: alpha(colors.ink, dark ? 0.16 : 0.1) }), [colors, dark]);
}

/** Series colours (the desktop's set, checked with the dataviz validator): blue first, then hues that stay apart for
 *  colour-blind readers. Orange and yellow fall below 3:1 on white, so every chart names its values in text. */
const SERIES = {
  light: ["#257de0", "#f47230", "#00a383", "#d99500", "#d9609a", "#6a4ce2", "#7a7a7a", "#008a17"],
  dark: ["#4a9bf0", "#e76624", "#14b896", "#d28e05", "#e66aa3", "#9887ef", "#9c9c9c", "#2fb544"],
} as const;
/** A series among `count`: up to three are steps of one hue (`hues.ts`). */
export const chartColor = (dark: boolean, index: number, count: number) => uiSeriesStep(dark ? "dark" : "light", index, count) ?? seriesColor(dark, index);
export const seriesColor = (dark: boolean, index: number) => SERIES[dark ? "dark" : "light"][index % 8]!;
