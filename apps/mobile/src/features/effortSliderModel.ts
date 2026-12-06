// The effort slider's detents (EffortSlider.tsx), pure so the mapping is tested
// without a device (tests/effort-slider.test.mjs). Positions are the thumb's left
// edge along `span` (the track width less the thumb). Every function is a worklet:
// the pan gesture calls them on the UI thread.

/** The supported efforts, once each, in the agent's order ("" is the default, not a step). */
export function effortSteps(efforts: readonly (string | null | undefined)[] | null | undefined): string[] {
  const seen = new Set<string>();
  return (efforts ?? []).filter((effort): effort is string => {
    if (!effort || seen.has(effort)) return false;
    seen.add(effort);
    return true;
  });
}

/** Where the thumb rests at step `index` of `count`. */
export function stepPosition(index: number, count: number, span: number): number {
  "worklet";
  return count > 1 ? (span * Math.max(0, Math.min(count - 1, index))) / (count - 1) : 0;
}

/** The step nearest a position. */
export function nearestStep(position: number, count: number, span: number): number {
  "worklet";
  if (count <= 1 || span <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.round((position / span) * (count - 1))));
}

/**
 * Where a released thumb lands: its position projected along the release velocity
 * (pt/s), then the nearest step. A slider decelerates faster than a scroll view
 * (rate 0.99: a 1000 pt/s flick travels on about 100 pt), so a short flick moves
 * one or two detents, not to the end.
 */
export function projectedStep(position: number, velocity: number, count: number, span: number, rate = 0.99): number {
  "worklet";
  const projected = position + ((velocity / 1000) * rate) / (1 - rate);
  return nearestStep(Math.max(0, Math.min(span, projected)), count, span);
}

/**
 * Which step the thumb shows: the chosen effort, else the model's default effort
 * (the agent decides; the label says "Default"), else the middle step.
 */
export function sliderIndex(
  steps: readonly string[],
  effort: string | null | undefined,
  defaultEffort?: string | null,
): { index: number; isDefault: boolean } {
  const chosen = effort ? steps.indexOf(effort) : -1;
  if (chosen >= 0) return { index: chosen, isDefault: false };
  const fallback = defaultEffort ? steps.indexOf(defaultEffort) : -1;
  return { index: fallback >= 0 ? fallback : Math.floor((steps.length - 1) / 2), isDefault: true };
}
