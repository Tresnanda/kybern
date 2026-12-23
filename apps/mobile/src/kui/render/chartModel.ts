// What a `Chart` draws, from the block's props: pure, so the tests can pin it. One prop may hold 20,000 values, so a long
// series is thinned to what a plot has room for (`UI_DRAW`, `thinned`), keeping its ends and every peak; `source` says
// where each drawn point stands in the block's own data, because the block speaks its own indexes.
import type { UiElement, UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { thinned, UI_DRAW } from "../../../../../packages/kybern-client/src/ui/draw.ts";
import { textWidth, wordWidth } from "./metrics.ts";
import { bool, display, keys, num, oneOf, rows, str } from "./props.ts";

const KINDS = ["line", "bar", "area", "scatter", "pie"] as const;
export type Kind = (typeof KINDS)[number];
export interface Series {
  key: string;
  unit: string;
  /** NaN where the block has no value: a gap. */
  values: number[];
}
export interface ChartModel {
  kind: Kind;
  xKey: string;
  names: string[];
  numericX: number[] | null;
  series: Series[];
  stacked: boolean;
  height: number;
  source: readonly number[];
  total: number;
  /** The block's `selected`, in its own indexes. */
  selected: number | undefined;
}

const AMOUNT = /^\s*([$€£¥]?)\s*([-+−]?[\d,]*\.?\d+)\s*([a-zA-Z%°µ][a-zA-Z°µ/²³]{0,7})?\s*$/;
/** `29.2`, `"29.2"` or `"29.2 min"` as a number and the unit it was written with. */
function amount(v: UiJson | undefined): { value: number; unit: string } {
  if (typeof v === "number") return { value: Number.isFinite(v) ? v : Number.NaN, unit: "" };
  const m = typeof v === "string" ? AMOUNT.exec(v) : null;
  return m ? { value: Number(m[2]!.replace(/,/g, "").replace("−", "-")), unit: m[1] || m[3] || "" } : { value: Number.NaN, unit: "" };
}

/** The drawn point nearest to one of the block's own. */
export const closest = (source: readonly number[], at: number) => source.reduce((best, index, i) => (Math.abs(index - at) < Math.abs(source[best]! - at) ? i : best), 0);

export function chartModel(node: UiElement): ChartModel {
  const kind = oneOf<Kind>(node.props, "kind", KINDS, "line");
  const every = rows(node.props, "data");
  const first = every[0];
  const keyOf = (test: (v: UiJson) => boolean) => (first ? Object.keys(first).find((k) => test(first[k]!)) : undefined);
  const xKey = str(node.props, "x") ?? keyOf((v) => typeof v === "string") ?? keyOf(() => true) ?? "";
  const asked = keys(node.props, "y");
  const yKeys = (asked.length ? asked : Object.keys(first ?? {}).filter((k) => k !== xKey && every.some((row) => Number.isFinite(amount(row[k]).value)))).slice(0, UI_DRAW.chartSeries);
  const unit = str(node.props, "unit", "").trim();
  const full = yKeys.map((key): Series => {
    const cells = every.map((row) => amount(row[key]));
    return { key, unit: unit || cells.find((c) => c.unit)?.unit || "", values: cells.map((c) => c.value) };
  });
  const at = Math.round(num(node.props, "selected", -1));
  // A pie folds what it has no room for into one part, so it needs every value.
  const kept = kind === "pie" ? every.map((_, i) => i) : thinned(full.map((s) => s.values), kind === "bar" ? Math.max(24, Math.floor(UI_DRAW.chartBars / Math.max(1, full.length))) : UI_DRAW.chartPoints);
  // The chosen point is always one of them: the chart never names another than the block does.
  const source = kept.length < every.length && at >= 0 && at < every.length && !kept.includes(at) ? [...kept, at].sort((a, b) => a - b) : kept;
  // Points stand in order along a numeric axis, however the block listed them.
  const numeric = kind !== "bar" && kind !== "pie" && source.length > 1 && source.every((i) => typeof every[i]![xKey] === "number");
  if (numeric) source.sort((a, b) => (every[a]![xKey] as number) - (every[b]![xKey] as number));
  const data = source.map((i) => every[i]!);
  return {
    kind,
    xKey,
    // A year is a name, not a quantity: no grouping.
    names: data.map((row) => (typeof row[xKey] === "number" ? String(Number((row[xKey] as number).toFixed(4))) : display(row[xKey]))),
    numericX: numeric ? data.map((row) => row[xKey] as number) : null,
    series: numeric || source.length < every.length ? full.map((s) => ({ ...s, values: source.map((i) => s.values[i]!) })) : full,
    stacked: bool(node.props, "stacked") && (kind === "bar" || kind === "area") && yKeys.length > 1,
    height: Math.max(80, Math.min(320, num(node.props, "height", kind === "pie" ? 160 : 180))),
    source,
    total: every.length,
    selected: at >= 0 && at < every.length ? at : undefined,
  };
}

/** The type size of an axis. */
export const AXIS_FONT = 12;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const CALENDAR = new Set([...MONTHS, ...WEEKDAYS].flatMap((w) => [w, w.slice(0, 3)]).concat(["sept", "tues", "thur", "thurs"]));
const TIME = new Set(["day", "week", "wk", "month", "quarter", "year", "hour", "sprint", "am", "pm", "h", "w", "q", "d", "fy"]);

/**
 * Whether the names are places along one line (dates, hours, weeks, "Run 1" to "Run 9") and not things of their own.
 * Along a line the shape is what matters and the names between can be left out.
 */
export function isSequence(names: readonly string[]): boolean {
  if (names.length < 3) return false;
  const parts = names.map((name) => name.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean));
  const numbered = names.map((name) => /\d/.test(name));
  if (parts.every((p, i) => (p.length > 0 || numbered[i]) && p.every((w) => CALENDAR.has(w) || (numbered[i] && TIME.has(w))))) return true;
  // The same few words over and over with a number that moves on, in any language.
  return names.length > 4 && numbered.every(Boolean) && new Set(parts.map((p) => p.join(" "))).size <= names.length / 3;
}

/** "January" as the axis writes it when there is no room for the whole word. */
export const shortName = (name: string) => name.replace(/\p{L}{4,}/gu, (w) => (CALENDAR.has(w.toLowerCase()) && w.length > 3 ? w.slice(0, 3) : w));

/** Names a phone can list one under another; more of them than this are a chart again. */
const MOST_ROWS = 12;
/**
 * Whether bars lie down, a row each with the name over its bar: for named things no column has room to name. What runs
 * along a line of time never does; it keeps its upright bars and thins its names.
 */
export function barsLieDown({ kind, series, names }: Pick<ChartModel, "kind" | "series" | "names">, width: number, factor: number): boolean {
  if (kind !== "bar" || series.length !== 1 || names.length > MOST_ROWS || series[0]!.values.some((v) => v < 0) || isSequence(names)) return false;
  const band = (width - 40) / Math.max(1, names.length);
  // Two short lines under a bar still read as its name.
  return Math.max(...names.flatMap((name) => [textWidth(name, AXIS_FONT) / 2, wordWidth(name, AXIS_FONT)])) * factor > band - 4;
}

/**
 * The names an axis writes, by index: one every `step`. A step that lands on both ends is best. Else bars count from the
 * first (each name stands under its own bar), and a line from its last point, the one its marker opens on.
 */
export function axisSteps(count: number, step: number, fromEnd = false): number[] {
  const last = count - 1;
  let by = Math.max(1, step);
  for (let s = by; s <= by * 1.5 && s <= last; s++)
    if (last % s === 0) {
      by = s;
      break;
    }
  const first = fromEnd ? last % by : 0;
  return Array.from({ length: Math.floor((last - first) / by) + 1 }, (_, i) => first + i * by);
}
