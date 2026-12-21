// `Chart`: line, area, scatter, bar and pie, drawn with react-native-svg in the series colours, with a readout line
// above that names the active point's values: values are always text, never colour alone.
//
// Touch: a tap on the plot picks the nearest point; dragging along it scrubs (the readout follows the finger) and picks
// where the finger lifts. A vertical drag stays the transcript's scroll. Picking calls the block's `onSelect`, with a
// selection haptic; without a handler the chart still scrubs locally.
import { memo, useMemo, useRef, useState } from "react";
import { View, type GestureResponderEvent } from "react-native";
import Svg, { Circle, G, Line, Path, Rect } from "react-native-svg";
import type { UiElement, UiJson } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { haptics } from "../../ui/haptics";
import { T, Tap } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";
import { alpha, seriesColor, useUi } from "./context";
import { arcPath, areaPath, bandPath, linePath, niceTicks, tickLabel, yDomain, type Point } from "./geometry";
import { bool, display, handler, keys, num, oneOf, rows, str, type Row } from "./props";

const KINDS = ["line", "bar", "area", "scatter", "pie"] as const;
type Kind = (typeof KINDS)[number];
const TABULAR = { fontVariant: ["tabular-nums" as const] };
const X_LABEL = 64;

export const Chart = memo(function Chart({ node }: { node: UiElement }) {
  const kind = oneOf<Kind>(node.props, "kind", KINDS, "line");
  const data = rows(node.props, "data").slice(0, 500);
  const xKey = str(node.props, "x") ?? firstKey(data, (v) => typeof v === "string") ?? firstKey(data, () => true) ?? "";
  const asked = keys(node.props, "y");
  const yKeys = (asked.length ? asked : Object.keys(data[0] ?? {}).filter((k) => k !== xKey && typeof data[0]![k] === "number")).slice(0, 8);
  const height = Math.max(80, Math.min(320, num(node.props, "height", kind === "pie" ? 160 : 180)));
  const selected = num(node.props, "selected");
  const onSelect = handler(node.props, "onSelect");
  const unit = str(node.props, "unit", "");
  const stacked = bool(node.props, "stacked") && (kind === "bar" || kind === "area") && yKeys.length > 1;
  const props: ChartProps = { data, xKey, yKeys, height, selected: selected === undefined ? undefined : Math.round(selected), onSelect, unit, stacked };
  if (!data.length || !yKeys.length) return <ChartEmpty height={height} />;
  return kind === "pie" ? <Pie {...props} /> : <Cartesian kind={kind} {...props} />;
});

type ChartProps = { data: Row[]; xKey: string; yKeys: string[]; height: number; selected?: number; onSelect?: string; unit: string; stacked: boolean };

function firstKey(data: Row[], test: (v: UiJson) => boolean): string | undefined {
  const row = data[0];
  return row ? Object.keys(row).find((k) => test(row[k]!)) : undefined;
}
const value = (row: Row | undefined, key: string): number => {
  const v = row?.[key];
  return typeof v === "number" ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : Number.NaN;
};

function ChartEmpty({ height }: { height: number }) {
  const { colors } = useTheme();
  return <View style={{ height, borderRadius: 12, backgroundColor: colors.raised }} />;
}

/** The line above the plot: the active point's x and every series' value, each beside its colour. */
function Readout({ data, xKey, yKeys, index, unit }: { data: Row[]; xKey: string; yKeys: string[]; index: number; unit: string }) {
  const { dark } = useTheme();
  const row = data[index];
  return (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", columnGap: 14, rowGap: 2, flexWrap: "wrap", minHeight: 22 }}>
      <T variant="footnote" tone="secondary" style={[TABULAR, { fontWeight: "500" }]}>
        {display(row?.[xKey])}
      </T>
      {yKeys.map((key, i) => (
        <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: seriesColor(dark, i) }} />
          {yKeys.length > 1 ? (
            <T variant="footnote" tone="secondary">
              {key}
            </T>
          ) : null}
          <T variant="footnote" style={[TABULAR, { fontWeight: "600" }]}>
            {`${display(row?.[key])}${unit && Number.isFinite(value(row, key)) ? ` ${unit}` : ""}`}
          </T>
        </View>
      ))}
    </View>
  );
}

function Cartesian({ kind, data, xKey, yKeys, height, selected, onSelect, unit, stacked }: ChartProps & { kind: Exclude<Kind, "pie"> }) {
  const { colors, dark } = useTheme();
  const { dispatch, interactive } = useUi();
  const [width, setWidth] = useState(0);
  const [scrub, setScrub] = useState<number | null>(null);
  const n = data.length;
  const top = (row: Row | undefined, k: number) => (stacked ? yKeys.slice(0, k + 1).reduce((sum, key) => sum + (value(row, key) || 0), 0) : value(row, yKeys[k]!));
  const base = (row: Row | undefined, k: number) => (stacked && k > 0 ? top(row, k - 1) : 0);
  const all = stacked ? data.map((row) => top(row, yKeys.length - 1)) : data.flatMap((row) => yKeys.map((k) => value(row, k)));
  const [lo, hi] = yDomain(all, kind === "bar" || kind === "area");
  const ticks = niceTicks(lo, hi, Math.max(2, Math.min(4, Math.floor(height / 48)))).filter((v) => v >= lo - 1e-9 && v <= hi + 1e-9);
  // Room for the longest tick label at 11 pt (Inter on Android runs wider than SF), plus 8 pt before the plot.
  const gutter = Math.max(...ticks.map((v) => tickLabel(v).length)) * 8 + 12;
  const plotW = Math.max(0, width - gutter);
  const numericX = kind !== "bar" && data.every((row) => typeof row[xKey] === "number");
  const xs = data.map((row) => row[xKey] as number);
  const [xlo, xhi] = numericX ? [Math.min(...xs), Math.max(...xs)] : [0, Math.max(1, n - 1)];
  const pad = kind === "bar" ? 0 : 8;
  const band = plotW / Math.max(1, n);
  const xAt = (i: number) =>
    kind === "bar" ? band * (i + 0.5) : n === 1 && !numericX ? plotW / 2 : pad + ((numericX ? xs[i]! - xlo : i) / (xhi - xlo || 1)) * (plotW - pad * 2);
  const yAt = (v: number) => 4 + (height - 8) - ((v - lo) / (hi - lo || 1)) * (height - 8);
  const series = useMemo(() => {
    if (plotW <= 0 || kind === "bar") return [];
    return yKeys.map((_, k) => {
      const points = data.map((row, i): Point | null => {
        const v = top(row, k);
        return Number.isFinite(v) ? { x: xAt(i), y: yAt(v) } : null;
      });
      const fill =
        kind === "area"
          ? stacked
            ? bandPath(points, data.map((row, i) => ({ x: xAt(i), y: yAt(base(row, k)) })))
            : areaPath(points, yAt(Math.max(lo, 0)))
          : "";
      return { points, line: linePath(points), fill };
    });
    // xAt/yAt are pure functions of the values below.
  }, [kind, data, yKeys, plotW, height, lo, hi, stacked]);
  const active = scrub ?? (selected !== undefined && selected >= 0 && selected < n ? selected : null);
  const shown = active ?? n - 1;

  // Touch: the nearest point to the finger; the hit areas meet halfway between neighbours.
  const nearest = (x: number) => {
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(xAt(i) - x) < Math.abs(xAt(best) - x)) best = i;
    return best;
  };
  const last = useRef<number | null>(null);
  const track = (event: GestureResponderEvent) => {
    const i = nearest(event.nativeEvent.locationX);
    if (i !== last.current) {
      last.current = i;
      setScrub(i);
    }
  };
  const pick = () => {
    const i = last.current;
    last.current = null;
    setScrub(null);
    if (i === null) return;
    if (interactive && onSelect && i !== selected) {
      haptics.select();
      dispatch(onSelect, [i]);
    }
  };
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / X_LABEL))));
  const grid = alpha(colors.ink, 0.07);
  return (
    <View onLayout={(e) => setWidth(Math.round(e.nativeEvent.layout.width))} style={{ gap: 10, minWidth: 0 }}>
      <Readout data={data} xKey={xKey} yKeys={yKeys} index={shown} unit={unit} />
      <View style={{ flexDirection: "row" }}>
        <View style={{ width: gutter, height }}>
          {ticks.map((v) => (
            <View key={v} style={{ position: "absolute", left: 0, width: gutter - 8, top: yAt(v) - 8, height: 16, alignItems: "flex-end" }}>
              <T variant="caption" tone="muted" numberOfLines={1} style={[TABULAR, { fontSize: 11, lineHeight: 16 }]} maxFontSizeMultiplier={1.2}>
                {tickLabel(v)}
              </T>
            </View>
          ))}
        </View>
        <View
          accessible
          accessibilityRole={onSelect ? "adjustable" : "image"}
          accessibilityLabel={`${kind} chart of ${yKeys.join(", ")} by ${xKey}`}
          accessibilityValue={{ text: `${display(data[shown]?.[xKey])}: ${yKeys.map((k) => display(data[shown]?.[k])).join(", ")}` }}
          accessibilityActions={onSelect ? [{ name: "increment" }, { name: "decrement" }] : undefined}
          onAccessibilityAction={(event) => {
            const i = Math.max(0, Math.min(n - 1, shown + (event.nativeEvent.actionName === "increment" ? 1 : -1)));
            if (interactive && onSelect) dispatch(onSelect, [i]);
          }}
          onStartShouldSetResponder={() => interactive}
          onResponderGrant={track}
          onResponderMove={track}
          onResponderRelease={pick}
          onResponderTerminate={() => {
            last.current = null;
            setScrub(null);
          }}
          onResponderTerminationRequest={() => true}
          style={{ width: plotW, height }}
        >
          {plotW > 0 ? (
            <Svg width={plotW} height={height}>
              {ticks.map((v) => (
                <Line key={v} x1={0} x2={plotW} y1={yAt(v)} y2={yAt(v)} stroke={v === 0 ? alpha(colors.ink, 0.18) : grid} strokeWidth={1} />
              ))}
              {active !== null && kind !== "bar" ? <Line x1={xAt(active)} x2={xAt(active)} y1={0} y2={height} stroke={alpha(colors.ink, 0.25)} strokeWidth={1} /> : null}
              {kind === "bar" ? (
                <Bars data={data} yKeys={yKeys} band={band} yAt={yAt} zero={yAt(Math.max(lo, Math.min(0, hi)))} active={active} stacked={stacked} top={top} base={base} />
              ) : (
                series.map((s, k) => {
                  const color = seriesColor(dark, k);
                  return (
                    <G key={yKeys[k]}>
                      {s.fill ? <Path d={s.fill} fill={color} fillOpacity={stacked ? 0.3 : 0.14} /> : null}
                      {kind !== "scatter" ? <Path d={s.line} stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" fill="none" /> : null}
                      {kind === "scatter" || (kind === "line" && n <= 24)
                        ? s.points.map((p, i) => (p ? <Circle key={i} cx={p.x} cy={p.y} r={kind === "scatter" ? 4 : 2.5} fill={color} fillOpacity={kind === "scatter" ? 0.85 : 1} /> : null))
                        : null}
                      {active !== null && s.points[active] ? (
                        <G>
                          <Circle cx={s.points[active]!.x} cy={s.points[active]!.y} r={7} fill={alpha(color, 0.25)} />
                          <Circle cx={s.points[active]!.x} cy={s.points[active]!.y} r={4} fill={color} />
                        </G>
                      ) : null}
                    </G>
                  );
                })
              )}
            </Svg>
          ) : null}
        </View>
      </View>
      <View style={{ height: 16, marginStart: gutter, marginTop: -4 }}>
        {plotW > 0
          ? data.map((row, i) =>
              (i % labelEvery !== 0 && i !== n - 1) || (i !== n - 1 && n - 1 - i < labelEvery * 0.6) ? null : (
                <View
                  key={i}
                  style={{
                    position: "absolute",
                    top: 0,
                    height: 16,
                    width: X_LABEL,
                    left: Math.max(0, Math.min(plotW - X_LABEL, xAt(i) - X_LABEL / 2)),
                    alignItems: xAt(i) - X_LABEL / 2 < 0 ? "flex-start" : xAt(i) + X_LABEL / 2 > plotW ? "flex-end" : "center",
                  }}
                >
                  <T variant="caption" tone={i === active ? "ink" : "muted"} numberOfLines={1} style={[TABULAR, { fontSize: 11, lineHeight: 16 }]} maxFontSizeMultiplier={1.2}>
                    {display(row[xKey])}
                  </T>
                </View>
              ),
            )
          : null}
      </View>
    </View>
  );
}

function Bars({
  data,
  yKeys,
  band,
  yAt,
  zero,
  active,
  stacked,
  top,
  base,
}: {
  data: Row[];
  yKeys: string[];
  band: number;
  yAt: (v: number) => number;
  zero: number;
  active: number | null;
  stacked: boolean;
  top: (row: Row | undefined, k: number) => number;
  base: (row: Row | undefined, k: number) => number;
}) {
  const { dark } = useTheme();
  const side = yKeys.length > 1 && !stacked;
  const group = band * (side ? 0.72 : 0.58);
  const gap = side ? 2 : 0;
  const bar = side ? Math.max(1, (group - gap * (yKeys.length - 1)) / yKeys.length) : Math.max(1, group);
  return (
    <>
      {data.map((row, i) =>
        yKeys.map((key, s) => {
          const v = stacked ? top(row, s) : value(row, key);
          if (!Number.isFinite(v) || (stacked && !value(row, key))) return null;
          const from = stacked ? yAt(base(row, s)) - (s > 0 ? 2 : 0) : zero;
          const y = yAt(v);
          const h = Math.max(1, Math.abs(from - y));
          const last = !stacked || yKeys.slice(s + 1).every((k) => !value(row, k));
          return (
            <Rect
              key={`${i}:${key}`}
              x={band * i + (band - group) / 2 + (side ? s * (bar + gap) : 0)}
              y={Math.min(y, from)}
              width={bar}
              height={h}
              rx={last ? Math.min(4, bar / 2, h / 2) : 0}
              fill={seriesColor(dark, s)}
              opacity={active === null || active === i ? 1 : 0.4}
            />
          );
        }),
      )}
    </>
  );
}

function Pie({ data, xKey, yKeys, height, selected, onSelect, unit }: ChartProps) {
  const { colors, dark } = useTheme();
  const { dispatch, interactive } = useUi();
  const key = yKeys[0]!;
  const values = data.slice(0, 8).map((row) => Math.max(0, value(row, key) || 0));
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const size = Math.min(height, 168);
  const slices = useMemo(() => {
    let at = 0;
    const gap = values.length > 1 ? 1 / (size / 2) : 0;
    return values.map((v) => {
      const start = at;
      const end = at + (v / total) * Math.PI * 2;
      at = end;
      return arcPath(size / 2, size / 2, size / 2, size * 0.31, start + gap, Math.max(start + gap, end - gap));
    });
  }, [values.join(","), size]);
  const active = selected !== undefined && selected >= 0 && selected < values.length ? selected : null;
  const choose = (i: number) => {
    if (!interactive || !onSelect || i === selected) return;
    haptics.select();
    dispatch(onSelect, [i]);
  };
  return (
    <View accessibilityLabel={`Pie chart of ${key} by ${xKey}`} style={{ gap: 12, alignItems: "center", minWidth: 0 }}>
      <View style={{ width: size, height: size }}>
        <Svg width={size} height={size}>
          {slices.map((d, i) => (
            <Path key={i} d={d} fill={seriesColor(dark, i)} opacity={active === null || active === i ? 1 : 0.35} />
          ))}
        </Svg>
        {active !== null ? (
          <View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, width: size, height: size, alignItems: "center", justifyContent: "center" }}>
            <T variant="headline" style={TABULAR}>{`${Math.round((values[active]! / total) * 100)}%`}</T>
          </View>
        ) : null}
      </View>
      <View style={{ alignSelf: "stretch", gap: 2 }}>
        {data.slice(0, 8).map((row, i) => (
          <Tap
            key={i}
            label={`${display(row[xKey])}, ${Math.round((values[i]! / total) * 100)}%`}
            selected={i === active}
            feedback="highlight"
            disabled={!onSelect}
            dimWhenDisabled={false}
            onPress={() => choose(i)}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8, borderRadius: 10, backgroundColor: i === active ? colors.raised : undefined }}
          >
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: seriesColor(dark, i) }} />
            <T variant="subhead" numberOfLines={1} style={{ flex: 1 }}>
              {display(row[xKey])}
            </T>
            {unit !== "%" ? (
              <T variant="subhead" tone="secondary" style={TABULAR}>
                {`${display(values[i])}${unit ? ` ${unit}` : ""}`}
              </T>
            ) : null}
            <T variant="footnote" tone="muted" style={[TABULAR, { width: 40, textAlign: "right" }]}>
              {`${Math.round((values[i]! / total) * 100)}%`}
            </T>
          </Tap>
        ))}
      </View>
    </View>
  );
}
