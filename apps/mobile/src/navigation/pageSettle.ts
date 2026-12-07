// When a pushed page may start its deferred work, and how much of a list its
// first frame draws. Pure, so the worklet in `PageSettled.tsx` and the tests
// share it.
//
// A push draws the page chrome and the first screenful of rows from the
// phone's copies, and the slide starts on the frame after that. Everything
// else (rows past the first screen, older transcript pages) waits for the
// slide to land: work mounted during the slide is native views the UI thread
// builds while it should be moving the page, so the slide either starts late
// or skips its first frames.

/** The library's per-screen motion values, as plain numbers. */
export type OpenMotion = {
  /** 0 off screen, 1 in place (the library's `animationProgress`). */
  progress: number;
  /** 1 while the page is being dismissed. */
  closing: number;
};

/**
 * The open transition has landed: the page is in place and not leaving. The
 * same test the library uses before it calls its own `completeOpen`. Once
 * true it stays true for the page (see `nextSettled`).
 */
export function openLanded({ progress, closing }: OpenMotion): boolean {
  "worklet";
  return !closing && progress >= 1;
}

/** Settling is one-way: a page that landed never goes back to deferring work, even while a back swipe drags it. */
export function nextSettled(settled: boolean, motion: OpenMotion): boolean {
  "worklet";
  return settled || openLanded(motion);
}

/**
 * Rows a list draws in its first frame: what fits under the chrome, plus one
 * partly visible row. `rowHeight` is the shortest full row, so the count errs
 * towards one row too many rather than a gap at the bottom.
 */
export function firstScreenRows({
  viewportHeight,
  chromeHeight,
  rowHeight,
  min = 4,
  max = 20,
}: {
  viewportHeight: number;
  chromeHeight: number;
  rowHeight: number;
  min?: number;
  max?: number;
}): number {
  if (!(viewportHeight > 0) || !(rowHeight > 0)) return min;
  const rows = Math.ceil(Math.max(0, viewportHeight - chromeHeight) / rowHeight) + 1;
  return Math.min(max, Math.max(min, rows));
}

/**
 * The list window (in viewports, React Native's `windowSize`) while the page
 * slides and after it lands. While sliding only the visible screen is kept,
 * so the list mounts nothing past the first screenful during the slide.
 */
export function listWindow(settled: boolean, after: number): number {
  return settled ? after : 1;
}
