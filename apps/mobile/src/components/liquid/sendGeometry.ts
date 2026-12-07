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

/**
 * Following a landing spot that moves while the message is in the air.
 *
 * The flight reads the destination bubble's place every frame. Continuous
 * motion (the keyboard closing, an animated scroll) is followed exactly, so
 * the bubble stays glued to the row it lands on. A step (a row inserted above
 * it, the list clamping when the composer shrinks, an instant scroll, the
 * hand-off from Home's bubble to the thread's) is never shown as a step: the
 * bubble keeps its place and velocity and a critically damped spring carries
 * the difference away, so it glides onto the new spot.
 */
export type Retarget = {
  /** The latest measured displacement. */
  raw: number;
  /** Its change over the previous frame, to tell steady motion from a step. */
  delta: number;
  /** What the spring still owes: the bubble is drawn at `raw + offset`. */
  offset: number;
  velocity: number;
};

export const RETARGET_REST: Retarget = { raw: 0, delta: 0, offset: 0, velocity: 0 };
/** A change below this in one frame is never a step. */
export const RETARGET_STEP = 16;
/** The spring's natural frequency (rad/s): settles in about 250 ms, without overshoot. */
const RETARGET_OMEGA = 24;

/** A change is a step when it is large and far faster than the motion before it. */
export function isRetargetStep(delta: number, previousDelta: number) {
  "worklet";
  return Math.abs(delta) > RETARGET_STEP && Math.abs(delta) > 3 * Math.abs(previousDelta) + 4;
}

export function stepRetarget(state: Retarget, raw: number, dtMs: number): Retarget {
  "worklet";
  const delta = raw - state.raw;
  let offset = state.offset;
  // Absorb a step: the drawn position (raw + offset) does not move this frame.
  if (isRetargetStep(delta, state.delta)) offset -= delta;
  const dt = Math.max(0, Math.min(64, dtMs)) / 1000;
  // Critically damped spring towards zero, exact over the frame (no overshoot at any frame rate).
  const decay = Math.exp(-RETARGET_OMEGA * dt);
  const b = state.velocity + RETARGET_OMEGA * offset;
  const nextOffset = (offset + b * dt) * decay;
  const nextVelocity = (b - RETARGET_OMEGA * (offset + b * dt)) * decay;
  return {
    raw,
    delta: isRetargetStep(delta, state.delta) ? 0 : delta,
    offset: Math.abs(nextOffset) < 0.05 && Math.abs(nextVelocity) < 1 ? 0 : nextOffset,
    velocity: Math.abs(nextOffset) < 0.05 && Math.abs(nextVelocity) < 1 ? 0 : nextVelocity,
  };
}

/** Where to draw: the measured spot plus what the spring still owes. */
export const retargetShown = (state: Retarget) => {
  "worklet";
  return state.raw + state.offset;
};

/** Nothing left to carry: the overlay sits exactly on the row and can hand over to it. */
export const retargetSettled = (state: Retarget) => {
  "worklet";
  return Math.abs(state.offset) < 0.5;
};
