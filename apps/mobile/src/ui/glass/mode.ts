// Glass mode: which material a floating surface draws, decided once per render
// from the platform and the reader's accessibility settings. Pure, so the rule
// is tested without a device (tests/design-system.test.mjs).
//
//   liquid  iOS 26+: native Liquid Glass (`expo-glass-effect` GlassView).
//   blur    older iOS: a system chrome blur with a tint, soft shadow, no hairline.
//   solid   Android, and iOS with Reduce Transparency or Increase Contrast:
//           an opaque `surface` with a soft shadow; the accessibility cases add a
//           defined 1 pt edge.

export type GlassMode = "liquid" | "blur" | "solid";

export type GlassEnvironment = {
  platform: string;
  /** Liquid Glass is available and its API is safe to call (`expo-glass-effect`). */
  liquidAvailable: boolean;
  reduceTransparency: boolean;
  /** iOS Increase Contrast ("darker system colors") or Android high-contrast text. */
  increaseContrast: boolean;
};

export function resolveGlassMode(env: GlassEnvironment): GlassMode {
  if (env.platform !== "ios") return "solid";
  if (env.reduceTransparency || env.increaseContrast) return "solid";
  return env.liquidAvailable ? "liquid" : "blur";
}

/** A solid surface draws a 1 pt edge when the reader asked for more contrast or less transparency. */
export function glassNeedsEdge(env: GlassEnvironment): boolean {
  return env.reduceTransparency || env.increaseContrast;
}

/** Kit colours that sit on or under glass, per appearance. */
export function glassTokens(dark: boolean) {
  return {
    /** Tint over the blur fallback (older iOS). */
    tint: dark ? "#2020209E" : "#FFFFFFA8",
    /** A control's well inside a glass card (the "+" circle, the model pill). */
    well: dark ? "#FFFFFF17" : "#0000000A",
    /** The unfilled track of a small gauge on glass (the context ring): at least 3:1 on the glass. */
    track: dark ? "#767676" : "#949494",
    /** Soft lift under a floating surface. */
    shadow: dark ? "0 6px 24px #00000059" : "0 6px 24px #0000001A",
    /** A smaller lift for 36–44 pt circles and pills. */
    shadowSmall: dark ? "0 3px 14px #0000004D" : "0 3px 14px #00000014",
  } as const;
}

/**
 * Where a glass surface starts when it appears (and ends when it leaves).
 * Liquid Glass stops drawing below about 0.1 opacity, and a GlassView that
 * mounts fully transparent may never draw at all, so a glass entrance starts
 * at `opacity` 0.4 and carries the rest of the change on a small scale and a
 * rise from its anchor. Reduce Motion keeps the opacity step and drops the
 * travel. Pure, so tests guard the floor (tests/design-system.test.mjs).
 */
export const GLASS_ENTER_FROM = { opacity: 0.4, scale: 0.94, rise: 10 } as const;
/** Where a leaving glass surface ends: it shrinks and sinks toward its anchor as it fades. */
export const GLASS_EXIT_TO = { opacity: 0, scale: 0.96, rise: 6 } as const;

/**
 * How a glass trigger (a "…" circle, a menu button) hides while the menu that
 * grew out of it is open. Not 0: UIKit treats alpha under 0.01 as hidden, and
 * a Liquid Glass view snapped to 0 may not redraw its material when it comes
 * back, leaving bare icons. Just above that floor the glass stops drawing (it
 * reads as gone under the menu) and redraws the moment the menu closes.
 */
export const GLASS_HIDDEN = { opacity: 0.02 } as const;
