// Android's type: Inter in place of SF Pro (Apple's licence keeps SF on Apple
// platforms). Android doesn't pick a weight out of a custom family, so every
// weight is its own family name, chosen here and nowhere else. iOS keeps the
// system font and never calls this. Pure, so tests import it without React Native.

/** Inter's text cut (opsz 14), from `@expo-google-fonts/inter`. */
export const INTER = {
  400: "Inter_400Regular",
  500: "Inter_500Medium",
  600: "Inter_600SemiBold",
  700: "Inter_700Bold",
} as const;

/** Inter Display (rsms/inter 4.1, `assets/fonts`): the tighter cut drawn for large sizes, like SF Pro Display. */
export const INTER_DISPLAY = {
  300: "InterDisplay-Light",
  500: "InterDisplay-Medium",
  600: "InterDisplay-SemiBold",
  700: "InterDisplay-Bold",
} as const;

/** From this size up titles use the display cut, as SF switches to SF Pro Display at 20 pt (Inter Display's range starts higher). */
export const DISPLAY_FROM = 28;

type Weight = string | number | null | undefined;

/** A `fontWeight` as a number: "bold" 700, "normal"/unset 400, "medium" 500, anything else rounded to a hundred. */
export function weightOf(weight: Weight): number {
  if (weight == null || weight === "normal" || weight === "regular") return 400;
  if (weight === "bold") return 700;
  if (weight === "medium") return 500;
  if (weight === "semibold") return 600;
  if (weight === "light" || weight === "ultralight" || weight === "thin") return 300;
  if (weight === "heavy" || weight === "black") return 700;
  const n = Number(weight);
  return Number.isFinite(n) ? Math.round(n / 100) * 100 : 400;
}

/**
 * The family for a weight at a size. Large text takes the display cut in its
 * own weight (300–400 draw Light; 500, 600 and 700 their Display faces: the
 * bold titles and greeting are Inter Display Bold). Smaller text takes Inter's
 * text cut. Light never goes below the display sizes (thin strokes break up
 * small text); weights clamp to the faces that ship.
 */
export function interFamily(weight: Weight, fontSize?: number): string {
  const large = (fontSize ?? 14) >= DISPLAY_FROM;
  const w = Math.min(700, Math.max(large ? 300 : 400, weightOf(weight)));
  if (large) return INTER_DISPLAY[w <= 400 ? 300 : (w as 500 | 600 | 700)];
  return INTER[Math.max(400, w) as keyof typeof INTER];
}

/** Below this, text keeps the font's own spacing (Inter 4's text cut is already spaced for reading sizes). */
export const TRACK_FROM = 20;

/**
 * Size-specific tracking in points, the job SF's tracking table does for the
 * system font: 0 for body and smaller, then Inter's dynamic metrics
 * (−0.0223 + 0.185·e^(−0.1745·size) em) for headings: −0.33 at 20, −0.59 at
 * 28, −0.89 at 40 (−0.017 to −0.022 em). Rounded to a hundredth.
 */
export function interTracking(fontSize: number): number {
  if (fontSize < TRACK_FROM) return 0;
  const em = -0.0223 + 0.185 * Math.exp(-0.1745 * fontSize);
  return Math.round(em * fontSize * 100) / 100;
}

/** Every family the Android build loads, for `useFonts` and the tests. */
export const ANDROID_FAMILIES = [...Object.values(INTER), ...Object.values(INTER_DISPLAY)];
