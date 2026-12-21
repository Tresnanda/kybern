// What every Kybern UI renderer can reach (one provider per block, `UiBlockView`), and the block's design words mapped
// onto the Ink tokens: spacing on the September scale, tones on the palette's semantic colours, chart series colours.
import { createContext, useContext } from "react";
import type { UiHostAction, UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import type { Colors } from "../../ui/theme";

export interface UiRenderContext {
  dispatch(handler: string, args: UiJson[]): void;
  act(action: UiHostAction): void;
  /** The thread whose reply holds the block; project rows open through it. Null in the gallery. */
  threadId: string | null;
  /** False in a static capture: controls draw, nothing dispatches. */
  interactive: boolean;
}

const fallback: UiRenderContext = { dispatch() {}, act() {}, threadId: null, interactive: false };
export const UiContext = createContext<UiRenderContext>(fallback);
export const useUi = () => useContext(UiContext);

/** The block's spacing words on the September scale (xs 4, sm 8, md 12, lg 20, xl 28). */
export const GAP = { none: 0, xs: 4, sm: 8, md: 12, lg: 20, xl: 28 } as const;
export type GapWord = keyof typeof GAP;
export const GAP_WORDS = Object.keys(GAP) as GapWord[];
/** Between a block's top-level parts. */
export const BLOCK_GAP = 16;

export const TONES = ["neutral", "info", "success", "warning", "danger", "accent"] as const;
export type UiTone = (typeof TONES)[number];
/** Inks for text and strokes: the tones plus the text colours. */
export const INKS = ["ink", "muted", "faint", ...TONES] as const;
export type UiInk = (typeof INKS)[number];

export function inkColor(colors: Colors, ink: UiInk): string {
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
      return colors.positive;
    case "warning":
      return colors.warning;
    case "danger":
      return colors.negative;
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
      return alpha(colors.positive, 0.12);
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

/** Series colours (the desktop's set, checked with the dataviz validator): blue first, then hues that stay apart for
 *  colour-blind readers. Orange and yellow fall below 3:1 on white, so every chart names its values in text. */
const SERIES = {
  light: ["#257de0", "#f47230", "#00a383", "#d99500", "#d9609a", "#6a4ce2", "#7a7a7a", "#008a17"],
  dark: ["#4a9bf0", "#e76624", "#14b896", "#d28e05", "#e66aa3", "#9887ef", "#9c9c9c", "#2fb544"],
} as const;
export const seriesColor = (dark: boolean, index: number) => SERIES[dark ? "dark" : "light"][index % 8]!;
