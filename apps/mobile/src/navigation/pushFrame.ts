// Where an Android page sits during a push, back or edge swipe. Pure math, so
// the interpolator (a worklet) and the tests share it.

/** How far a covered page drifts left while the new one slides over it (iOS: ~30 %). */
export const PARALLAX = 0.3;
/** The black veil over a covered page at the end of a push. */
export const DIM = 0.12;

export type PushFrame = {
  /** The page's horizontal offset in points. */
  x: number;
  /** The page's own opacity (only Reduce Motion fades). */
  opacity: number;
  /** The veil this page draws over the page under it. */
  dim: number;
};

/**
 * `own`: this page's progress (0 off screen, 1 in place; a finger drags it down).
 * `above`: the progress of a page pushed over this one, or 0 when what sits on
 * top is a sheet, a fade or nothing: only a push moves the page under it.
 */
export function pushFrame(
  width: number,
  own: number,
  above: number,
  reduced: boolean,
): PushFrame {
  "worklet";
  const shown = Math.min(1, Math.max(0, own));
  if (reduced) return { x: 0, opacity: shown, dim: 0 };
  const covered = Math.min(1, Math.max(0, above));
  return {
    x: width * (1 - own) - width * PARALLAX * covered,
    opacity: 1,
    dim: DIM * shown,
  };
}

/** What a route declares about its own motion (`pushOptions` sets it). */
export type PageMeta = {
  /** A push: the page under this one drifts left and dims while it moves. */
  push?: boolean;
  /** Shown in place on arrival (a `router.replace` between thread routes). */
  instant?: boolean;
  /** Fades in on arrival (the composer's message already flew there); back still slides. */
  fadeIn?: boolean;
  /** Reduce Motion / Remove animations: every move is a cross-fade. */
  reduced?: boolean;
};

/** The slice of the library's per-screen transition state the pose reads. */
export type PageState = {
  progress: number;
  entering: number;
  closing?: number;
  meta?: PageMeta;
};

/**
 * How much the page pushed over this one covers it, 0 to 1.
 *
 * `focused`: this route is the top of its stack, so nothing is pushed over it
 * whatever the library still reports as `next`. This is the fail-safe that
 * returns a page to rest after a pop the library didn't animate (a system
 * back, a `dismissTo`, a replace) or a close that never settled.
 */
export function coveredBy(next: PageState | undefined, focused: boolean): number {
  "worklet";
  if (focused || !next) return 0;
  const above = next.meta;
  if (!above?.push || above.reduced) return 0;
  // A page that finished closing is gone even if its state outlives it a frame.
  if (next.closing && next.progress <= 0) return 0;
  const arriving = next.entering === 1;
  if (above.instant && arriving) return 1;
  if (above.fadeIn && arriving) return 0;
  return next.progress;
}

/**
 * The pose of any page in the Android stack, every frame. It always returns
 * every key it can ever set, so a page left with no page above it is written
 * back to rest instead of keeping its last transform: Reanimated leaves a key
 * an animated style stops returning at its last value.
 *
 * A route that isn't a push (Home, a sheet) never moves by its own progress;
 * it only drifts when a push covers it.
 */
export function pagePose(
  width: number,
  current: PageState,
  next: PageState | undefined,
  focused: boolean,
): PushFrame {
  "worklet";
  const own = current.meta;
  const entering = current.entering === 1;
  if (own?.reduced || (own?.fadeIn && entering)) {
    return pushFrame(0, current.progress, 0, true);
  }
  const progress = !own?.push || (own.instant && entering) ? 1 : current.progress;
  const frame = pushFrame(width, progress, coveredBy(next, focused), false);
  return own?.push ? frame : { ...frame, dim: 0 };
}
