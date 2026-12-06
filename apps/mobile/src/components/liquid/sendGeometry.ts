// One cubic Bézier for the spatial path, independent of the shared timing:
// a horizontal departure, a gradual upward turn, and continued travel on both
// axes into the endpoint. The final control stays away from target X so the
// bubble never parks at the right edge while the vertical leg catches up.
export function sendTravel(progress: number) {
  "worklet";
  const p = Math.max(0, Math.min(1, progress));
  const remaining = 1 - p;
  const first = 3 * remaining * remaining * p;
  const second = 3 * remaining * p * p;
  const end = p * p * p;
  return {
    x: first * 0.5 + second * 0.76 + end,
    y: second * 0.05 + end,
  };
}

export function sendProgress(
  elapsed: number,
  keyboardAtSend: number,
  keyboardNow: number,
) {
  "worklet";
  const timed = Math.max(0, Math.min(1, elapsed));
  const initialHeight = Math.abs(keyboardAtSend);
  if (initialHeight < 1) return timed;
  const dismissal = Math.max(
    0,
    Math.min(1, 1 - Math.abs(keyboardNow) / initialHeight),
  );
  // The flight starts with native keyboard movement, never after it. Do not
  // reach the bubble while the keyboard is still carrying that bubble down.
  return Math.min(timed, dismissal);
}

export function sendEndpointOffset(
  progress: number,
  keyboardAtSend: number,
  keyboardNow: number,
  destinationX: number,
  destinationY: number,
) {
  "worklet";
  return sendEndpointShift(
    progress,
    Math.abs(keyboardAtSend) - Math.abs(keyboardNow),
    destinationX,
    destinationY,
  );
}

/**
 * The same, with the source's own measured displacement since the send (the
 * composer card moving with its dock) instead of one derived from the keyboard:
 * a dock that rides the keyboard less a home-indicator gap moves by less than
 * the keyboard does.
 */
export function sendEndpointShift(
  progress: number,
  sourceY: number,
  destinationX: number,
  destinationY: number,
) {
  "worklet";
  const travel = sendTravel(progress);
  // Move both ends of the curve with their layout. A fixed screen source and
  // descending destination bend an otherwise right-first curve the wrong way.
  return {
    x: destinationX * travel.x,
    y: sourceY * (1 - travel.y) + destinationY * travel.y,
  };
}

/**
 * Where the first message of a transcript sits: the thread list's padding.
 * Home lays out its outgoing bubble with the same insets, so the flight lands
 * on the rect the thread screen then draws and the switch has no step.
 */
export const TRANSCRIPT_INSET = { horizontal: 24, top: 16 } as const;

/**
 * The bubble surface condensing around the flying text: visible from the first
 * frame (never a blank frame between the text and its bubble), opaque early,
 * and growing from a tight hug to the bubble's own padding.
 */
export function sendSurfaceOpacity(progress: number) {
  "worklet";
  const p = Math.max(0, Math.min(1, progress));
  return p >= 0.2 ? 1 : 0.55 + (0.45 * p) / 0.2;
}
