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
