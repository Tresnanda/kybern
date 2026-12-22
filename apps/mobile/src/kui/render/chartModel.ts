// What a `Chart` draws, from the block's props: pure, so the tests can pin it. One prop may hold 20,000 values, so a long
// series is thinned to what a plot has room for (`UI_DRAW`, `thinned`), keeping its ends and every peak; `source` says
// where each drawn point stands in the block's own data, because the block speaks its own indexes.
import type { UiElement, UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { thinned, UI_DRAW } from "../../../../../packages/kybern-client/src/ui/draw.ts";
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
