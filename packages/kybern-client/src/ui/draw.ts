// How much of a block's data a client draws. One prop may carry 20,000 values (the sandbox's limit); a view that lays all of them
// out is unreadable and slow, so each part shows a first stretch and says what it left out. Shared, so the desktop and the phone
// stop at the same place.
export const UI_DRAW = {
  /** Rows of a `Table` once the reader asked for all of them. */
  tableRows: 200,
  tableColumns: 24,
  /** Points of a line, area or scatter chart, over all its series: more than the plot has pixels for. */
  chartPoints: 400,
  /** Columns of a bar chart, over all its series. */
  chartBars: 240,
  chartSeries: 8,
  /** Options of a `Choice`: past this it is a list to search, not a question. */
  choices: 12,
  /** `Segmented`: past this it is a menu. */
  segments: 8,
  menuOptions: 200,
  codeLines: 400,
  /** Pictures of a `Gallery` once the reader asked for all of them, and how many stand there before that. */
  pictures: 60,
  picturesFirst: 16,
  /** How far past its own box a `Drawing` draws, in box sizes. Nothing further out can be seen, and a rasteriser still walks
   *  every dash of a line a billion units long. A dashed outline longer than this many times that far is drawn solid. */
  drawingReach: 8,
} as const;

/** The furthest coordinate worth drawing in a box of `size` units (its longer side), inside groups that magnify it `scale` times. */
export const drawingLimit = (size: number, scale = 1): number => (size * UI_DRAW.drawingReach) / Math.max(1, scale);

const count = (n: number) => n.toLocaleString("en-US");
/** "Showing 200 of 5,000 rows", or null when nothing was left out. `noun` is plural. */
export function leftOut(shown: number, total: number, noun: string): string | null {
  return total > shown ? `Showing ${count(shown)} of ${count(total)} ${noun}` : null;
}

/** Which points of a long series to draw: the first, the last, and the lowest and highest of every stretch between, so a spike
 *  one point wide is still there. A stretch with no value at all keeps one, so a gap stays a gap. Ascending indexes; every index
 *  when the data fits. `series` are equally long, NaN for a missing value. */
export function thinned(series: readonly (readonly number[])[], limit: number): number[] {
  const n = series[0]?.length ?? 0;
  if (n <= limit || limit < 2) return Array.from({ length: n }, (_, i) => i);
  const buckets = Math.max(1, Math.floor((limit - 2) / (2 * series.length)));
  const keep = new Set([0, n - 1]);
  for (let b = 0; b < buckets; b++) {
    const from = 1 + Math.floor((b * (n - 2)) / buckets);
    const to = 1 + Math.floor(((b + 1) * (n - 2)) / buckets);
    for (const values of series) {
      let low = -1;
      let high = -1;
      for (let i = from; i < to; i++) {
        const v = values[i]!;
        if (!Number.isFinite(v)) continue;
        if (low < 0 || v < values[low]!) low = i;
        if (high < 0 || v > values[high]!) high = i;
      }
      keep.add(low < 0 ? from : low);
      keep.add(high < 0 ? from : high);
    }
  }
  return [...keep].sort((a, b) => a - b);
}
