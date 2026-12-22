// `Chart`: line, area, scatter, bar and pie, drawn with react-native-svg in the series colours. Values are always text,
// never colour alone.
//
//   ( 29.2 min  Dec 19 )                  the readout: above the plot and over the marker, so a finger never covers it
//   ──────────────────────────── 32       plot from the block's own edge, the scale on the trailing side
//        ╲__      │
//   ─────────╲____●───────────── 28
//   Dec 2      Dec 9      Dec 19
//
// Touch: a tap picks the nearest point; a sideways drag, or touch and hold, scrubs. The marker and the readout are on the
// point under the finger in the same frame, with no easing and no wait for the block, and each point crossed ticks. The
// block hears the point as it changes (at most every 50 ms) and its `selected` stands once it has answered. The marker
// travels only when the block itself moves it to the next point. The plot is drawn once: scrubbing moves four views over it.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import Svg, { Circle, Defs, G, Line, LinearGradient, Path, Stop } from "react-native-svg";
import { uiWithUnit } from "../../../../../packages/kybern-client/src/ui/catalog.ts";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { SELECT } from "../../components/liquid/motion";
import { T } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { chartModel, closest, type ChartModel, type Series } from "./chartModel";
import { UI_RING_REST, uiRingStep } from "../../../../../packages/kybern-client/src/ui/hues.ts";
import { alpha, chartColor, useKept, useLeading, useLines, useTextFactor, useUi, useWidth } from "./context";
import { arcPath, areaPath, bandPath, fittingTicks, linePath, niceTicks, smoothPath, tickLabel, type Point } from "./geometry";
import { fingerPan, useFinger, useLatest, type Finger } from "./gesture";
import { LeftOut } from "./leftOut";
import { textWidth } from "./metrics";
import { useOptimistic, useSend, useThrottled } from "./optimistic";
import { tick } from "./slider";
import { LEAD_GAP, PressRow, TARGET } from "./surface";

const TABULAR = { fontVariant: ["tabular-nums" as const] };
/** Above and below the plot's own lines, so a marker on the edge is whole. */
const INSET = 6;
const AXIS_FONT = 12;
const HOLD_MS = 180;

export const Chart = memo(function Chart({ node }: { node: UiElement }) {
  const model = useMemo(() => chartModel(node), [node]);
  const width = useWidth();
  const factor = useTextFactor(1.3);
  if (!model.names.length || !model.series.length) return <ChartEmpty height={model.height} open={!!node.open} />;
  if (model.kind === "pie") return <Pie node={node} model={model} />;
  return namesTooLong(model, width, factor) ? <NamedBars node={node} model={model} /> : <Cartesian node={node} model={model} />;
});

type ChartProps = { node: UiElement; model: ChartModel };

function ChartEmpty({ height, open }: { height: number; open: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={{ height, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: colors.raised, alignItems: "center", justifyContent: "center" }}>
      {open ? null : (
        <T variant="subhead" tone="secondary">
          No data to chart
        </T>
      )}
    </View>
  );
}

/** Everything the plot's geometry depends on, computed once per data and width. */
function useGeometry({ kind, series, numericX, names, stacked, height }: ChartModel) {
  const width = useWidth();
  const factor = useTextFactor(1.3);
  return useMemo(() => {
    const n = names.length;
    const value = (i: number, k: number) => series[k]!.values[i] ?? Number.NaN;
    const top = (i: number, k: number): number => (stacked ? series.slice(0, k + 1).reduce((sum, _, j) => sum + (value(i, j) || 0), 0) : value(i, k));
    const base = (i: number, k: number) => (stacked && k > 0 ? top(i, k - 1) : 0);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < n; i++)
      for (let k = 0; k < series.length; k++) {
        const v = top(i, k);
        if (!Number.isFinite(v)) continue;
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
    if (min > max) [min, max] = [0, 1];
    if (kind === "bar" || kind === "area") [min, max] = [Math.min(0, min), Math.max(0, max)];
    const ticks = fittingTicks(min, max, Math.max(2, Math.min(4, Math.floor(height / 40))));
    const lo = ticks[0]!;
    const hi = ticks[ticks.length - 1]!;
    const unit = series[0]!.unit;
    // A symbol reads well on every tick; a word there would say itself four times over.
    const labels = ticks.map((v) => uiWithUnit(tickLabel(v), SYMBOL.test(unit) && series.every((s) => s.unit === unit) ? unit : ""));
    const gutter = Math.ceil(Math.max(...labels.map((l) => textWidth(l, AXIS_FONT))) * factor) + 10;
    const plot = Math.max(1, width - gutter);
    const [from, to] = numericX ? [Math.min(...numericX), Math.max(...numericX)] : [0, Math.max(1, n - 1)];
    const band = plot / Math.max(1, n);
    const xs = names.map((_, i) => (kind === "bar" ? band * (i + 0.5) : n === 1 ? plot / 2 : INSET + ((numericX ? numericX[i]! - from : i) / (to - from || 1)) * (plot - INSET * 2)));
    const yAt = (v: number) => INSET + (height - INSET * 2) * (1 - (v - lo) / (hi - lo || 1));
    const ys = series.map((_, k) => names.map((_, i) => (Number.isFinite(top(i, k)) ? yAt(top(i, k)) : Number.NaN)));
    const zero = yAt(Math.max(lo, Math.min(0, hi)));
    return { n, plot, gutter, band, xs, ys, yAt, zero, ticks: ticks.map((v, i) => ({ v, y: yAt(v), label: labels[i]! })), lo, top, base, value, factor };
  }, [kind, series, numericX, names, height, stacked, width, factor]);
}
type Geometry = ReturnType<typeof useGeometry>;
const SYMBOL = /^\s*([%°]|\p{Sc}\s*$)/u;

const valueText = (series: Series, i: number) => {
  const v = series.values[i];
  return v === undefined || !Number.isFinite(v) ? "—" : uiWithUnit(v, series.unit);
};

/**
 * The chosen point in the drawn points' own indexes. `point` follows a finger (shown at once, sent at most every 50 ms),
 * `pick` is where it ends. With no handler the pick is the reader's own and stays; with one, the block's is the truth.
 */
function useSelection({ node, model }: ChartProps) {
  const send = useSend(node, "onSelect");
  const { source, selected } = model;
  const [own, setOwn] = useKept<number | null>(node.id, () => null);
  const { value, show, until } = useOptimistic(send.bound ? selected : (own ?? selected));
  const active = value === undefined ? -1 : closest(source, value);
  const throttled = useThrottled((at) => send(at));
  return {
    active,
    point(i: number) {
      tick();
      show(source[i]!);
      if (send.bound) void throttled(source[i]!);
    },
    pick(i: number) {
      const at = source[i]!;
      show(at);
      if (!send.bound) {
        setOwn(at);
        until(Promise.resolve());
        return;
      }
      const sent = throttled(at, true);
      if (sent) until(sent);
    },
  };
}

function Cartesian(props: ChartProps) {
  const { node, model } = props;
  const { kind, series, names, height } = model;
  const { interactive } = useUi();
  const { hair } = useLines();
  const { dark } = useTheme();
  const g = useGeometry(model);
  const { active, point: choose, pick: settleOn } = useSelection(props);
  // The readout names the latest point until another is picked.
  const shown = active >= 0 ? active : g.n - 1;

  const at = useSharedValue(shown);
  /** Whether the marker travels to the next point (the block moved it) or is simply there (the reader's finger). */
  const travel = useSharedValue(false);
  const dragging = useSharedValue(false);
  /** Whether a point was picked at all: a bar is lit only then. */
  const lit = useSharedValue(active >= 0);
  const slide = useFinger();
  /** The finger lifted and its point has not been handled yet. */
  const landing = useSharedValue(false);
  const press = useFinger();
  const [read, setRead] = useState(shown);
  // The pill stands where the value it shows is: with the app busy it may trail the marker, but it never names one point
  // over another.
  const told = useSharedValue(shown);
  useLayoutEffect(() => told.set(read), [read, told]);
  useEffect(() => {
    // As the slider's thumb: points still being handled after the finger lifted never move the marker back.
    if (dragging.get() || landing.get()) return;
    lit.set(active >= 0);
    setRead(shown);
    if (at.get() === shown) return;
    // Only to the next point: there the straight way is the line itself, never across values nobody measured.
    travel.set(Math.abs(at.get() - shown) === 1);
    at.set(shown);
  }, [shown, active >= 0]);

  const point = (i: number) => {
    setRead(i);
    choose(i);
  };
  const pick = (i: number) => {
    landing.set(false);
    setRead(i);
    settleOn(i);
  };

  const { xs, n } = g;
  const live = useRef({ pick });
  live.current = { pick };
  const onPoint = useLatest(point);
  const onPick = useCallback((i: number) => live.current.pick(i), []);
  const gesture = useMemo(() => {
    const nearest = (fx: number) => {
      "worklet";
      // The points stand in order, so the nearest is found by halving: a long series costs a scrub nothing.
      let low = 0;
      let high = n - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (xs[mid]! <= fx) low = mid;
        else high = mid;
      }
      return Math.abs(xs[high]! - fx) < Math.abs(xs[low]! - fx) ? high : low;
    };
    const follow = (fx: number) => {
      "worklet";
      const i = nearest(fx);
      lit.set(true);
      if (i === at.get()) return;
      travel.set(false);
      at.set(i);
      onPoint(i);
    };
    const scrub = (finger: Finger, hold?: number) =>
      fingerPan(
        finger,
        {
          start: (fx) => {
            "worklet";
            dragging.set(true);
            follow(fx);
          },
          move: follow,
          end: () => {
            "worklet";
            landing.set(true);
            scheduleOnRN(onPick, at.get());
          },
          settle: (dragged) => {
            "worklet";
            if (dragged) dragging.set(false);
          },
        },
        hold,
      ).enabled(interactive);
    const tap = Gesture.Tap()
      .enabled(interactive)
      .maxDuration(HOLD_MS + 100)
      .onEnd((event) => {
        "worklet";
        follow(event.x);
        scheduleOnRN(onPick, at.get());
      });
    return Gesture.Race(scrub(slide), scrub(press, HOLD_MS), tap);
  }, [xs, n, interactive]);

  const many = series.length > 1;
  const spoken = `${names[read] ?? ""}: ${series.map((s) => `${many ? `${s.key} ` : ""}${valueText(s, read)}`).join(", ")}`;
  return (
    <View style={{ minWidth: 0 }}>
      <Readout model={model} index={read} at={told} travel={travel} first={shown} xs={xs} room={g.plot + g.gutter} />
      <View style={{ flexDirection: "row" }}>
        <GestureDetector gesture={gesture}>
          <View
            accessible
            accessibilityRole={interactive ? "adjustable" : "image"}
            accessibilityLabel={summary(model)}
            accessibilityValue={{ text: spoken }}
            accessibilityActions={interactive ? [{ name: "increment" }, { name: "decrement" }] : undefined}
            onAccessibilityAction={(event) => {
              const i = Math.max(0, Math.min(n - 1, read + (event.nativeEvent.actionName === "increment" ? 1 : -1)));
              if (interactive && i !== read) pick(i);
            }}
            style={{ width: g.plot, height }}
          >
            {kind === "bar" ? <Band at={at} lit={lit} travel={travel} first={shown} xs={xs} width={g.band} height={height} color={hair} /> : null}
            <Plot model={model} g={g} />
            {kind !== "bar" ? (
              <>
                <Rule at={at} travel={travel} first={shown} xs={xs} height={height} />
                {series.map((s, k) => (
                  <Dot key={s.key} at={at} travel={travel} first={shown} xs={xs} ys={g.ys[k]!} color={chartColor(dark, k, series.length)} />
                ))}
              </>
            ) : null}
          </View>
        </GestureDetector>
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: g.gutter, height }}>
          {g.ticks.map(({ v, y, label }) => (
            <View key={v} style={{ position: "absolute", right: 0, left: 0, top: y - 10, height: 20, alignItems: "flex-end", justifyContent: "center" }}>
              <AxisText>{label}</AxisText>
            </View>
          ))}
        </View>
      </View>
      <XAxis names={names} numericX={model.numericX} g={g} bars={kind === "bar"} />
      {/* A thinned line still has its shape and every peak; a missing bar is a value nobody sees. */}
      {kind === "bar" ? <LeftOut shown={n} total={model.total} noun="bars" /> : null}
    </View>
  );
}

const READOUT = 30;

/** "Line chart of min by day, 6 points. Highest 31.4 min at Dec 2, lowest 28.9 min at Dec 16": the shape in a sentence. */
function summary({ kind, series, names, xKey, total }: ChartModel) {
  const name = `${kind[0]!.toUpperCase()}${kind.slice(1)} chart of ${series.map((s) => s.key).join(", ")} by ${xKey}, ${total} points`;
  const first = series[0]!;
  const finite = first.values.flatMap((v, i) => (Number.isFinite(v) ? [i] : []));
  if (series.length > 1 || finite.length < 2) return name;
  const most = finite.reduce((a, b) => (first.values[b]! > first.values[a]! ? b : a));
  const least = finite.reduce((a, b) => (first.values[b]! < first.values[a]! ? b : a));
  return `${name}. Highest ${valueText(first, most)} at ${names[most]}, lowest ${valueText(first, least)} at ${names[least]}`;
}

function AxisText({ children }: { children: string }) {
  const leading = useLeading();
  return (
    <T variant="caption" tone="muted" numberOfLines={1} maxFontSizeMultiplier={1.3} style={[TABULAR, { fontSize: AXIS_FONT, lineHeight: 16 }, leading]}>
      {children}
    </T>
  );
}

function Swatch({ color }: { color: string }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

/** Follows `at` to a point's position: at once while the finger scrubs, on the selection spring after a tap. */
function useAt(at: SharedValue<number>, travel: SharedValue<boolean>, first: number, places: number[]) {
  const position = useSharedValue(places[first] ?? 0);
  useAnimatedReaction(
    () => at.get(),
    (i, before) => {
      const to = places[i];
      if (to === undefined || !Number.isFinite(to)) return;
      // From nothing picked to a pick, or on new data, there is no place to travel from.
      position.set(travel.get() && before !== null && before >= 0 && before !== i ? withSpring(to, SELECT) : to);
    },
    [places],
  );
  return position;
}

/**
 * The value under the marker. One series: a pill that stays over the marker and inside the block, so a finger never
 * covers it. Two and more are their own legend: each name keeps its place beside its colour and only the values change.
 */
function Readout({ model, index, at, travel, first, xs, room }: { model: ChartModel; index: number; at: SharedValue<number>; travel: SharedValue<boolean>; first: number; xs: number[]; room: number }) {
  const { colors, dark } = useTheme();
  const x = useAt(at, travel, first, xs);
  const width = useSharedValue(0);
  const place = useAnimatedStyle(() => ({ opacity: width.get() ? 1 : 0, transform: [{ translateX: Math.max(0, Math.min(room - width.get(), x.get() - width.get() / 2)) }] }));
  const { series, names } = model;
  const hidden = { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" as const };
  const strong = [TABULAR, { fontWeight: "600" as const }];
  const leading = useLeading();
  const factor = useTextFactor();
  // Each value has the room of its longest, so nothing beside it moves while a finger does.
  const slots = useMemo(() => (series.length > 1 ? series.map((s) => Math.max(...s.values.map((_, i) => textWidth(valueText(s, i), 13)))) : []), [series]);
  // "7" alone could be either axis; "x 7" could not.
  const name = model.numericX && (model.kind === "scatter" || (model.xKey.length > 1 && !/year|date/i.test(model.xKey))) ? `${model.xKey} ${names[index]}` : (names[index] ?? "");
  if (series.length > 1)
    return (
      <View {...hidden} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 14, rowGap: 2, paddingBottom: 10 }}>
        <T variant="footnote" tone="secondary" numberOfLines={1} style={TABULAR}>
          {name}
        </T>
        {series.map((s, i) => (
          <View key={s.key} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Swatch color={chartColor(dark, i, series.length)} />
            <T variant="footnote" tone="secondary">
              {s.key}
            </T>
            <T variant="footnote" style={[strong, { minWidth: Math.ceil(slots[i]! * factor) }]}>
              {valueText(s, index)}
            </T>
          </View>
        ))}
      </View>
    );
  return (
    <View {...hidden} style={{ height: READOUT + 8 }}>
      <Animated.View
        onLayout={(event) => width.set(event.nativeEvent.layout.width)}
        style={[{ position: "absolute", top: 0, left: 0, maxWidth: room, height: READOUT, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderRadius: radius.sm, borderCurve: "continuous", backgroundColor: colors.raised }, place]}
      >
        <T variant="label" maxFontSizeMultiplier={1.3} style={[strong, leading]} numberOfLines={1}>
          {valueText(series[0]!, index)}
        </T>
        <T variant="footnote" tone="secondary" maxFontSizeMultiplier={1.3} numberOfLines={1} style={[TABULAR, { flexShrink: 1 }, leading]}>
          {name}
        </T>
      </Animated.View>
    </View>
  );
}

function Rule({ at, travel, first, xs, height }: { at: SharedValue<number>; travel: SharedValue<boolean>; first: number; xs: number[]; height: number }) {
  const { colors } = useTheme();
  const x = useAt(at, travel, first, xs);
  const place = useAnimatedStyle(() => ({ opacity: at.get() < 0 ? 0 : 1, transform: [{ translateX: x.get() - 0.5 }] }));
  // It starts at the readout, which hangs over the plot by the header's own padding.
  return <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: -8, width: 1, height: height + 8, backgroundColor: alpha(colors.ink, 0.22) }, place]} />;
}

function Dot({ at, travel, first, xs, ys, color }: { at: SharedValue<number>; travel: SharedValue<boolean>; first: number; xs: number[]; ys: number[]; color: string }) {
  const { colors } = useTheme();
  const x = useAt(at, travel, first, xs);
  const y = useAt(at, travel, first, ys);
  const place = useAnimatedStyle(() => ({ opacity: at.get() >= 0 && Number.isFinite(ys[at.get()] ?? Number.NaN) ? 1 : 0, transform: [{ translateX: x.get() - 7 }, { translateY: y.get() - 7 }] }));
  // A ring in the page's colour keeps the point apart from the line under it.
  return <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: 0, width: 14, height: 14, borderRadius: 7, borderWidth: 2.5, borderColor: colors.background, backgroundColor: color }, place]} />;
}

/** The picked bar's column: behind the bars, so their colours never change. */
function Band({ at, lit, travel, first, xs, width, height, color }: { at: SharedValue<number>; lit: SharedValue<boolean>; travel: SharedValue<boolean>; first: number; xs: number[]; width: number; height: number; color: string }) {
  const x = useAt(at, travel, first, xs);
  const w = Math.max(12, width - 4);
  const place = useAnimatedStyle(() => ({ opacity: lit.get() ? 1 : 0, transform: [{ translateX: x.get() - w / 2 }] }));
  return <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: -8, width: w, height: height + 8 - INSET, borderTopLeftRadius: 8, borderTopRightRadius: 8, borderBottomLeftRadius: 4, borderBottomRightRadius: 4, backgroundColor: color }, place]} />;
}

/** The drawing itself: grid, fills, lines and bars. Memoised on its data and size, so a scrub never draws it again. */
const Plot = memo(function Plot({ model, g }: { model: ChartModel; g: Geometry }) {
  const { kind, series, stacked, height } = model;
  const { colors, dark } = useTheme();
  const { n, plot, xs, ys, yAt, top, base } = g;
  return (
    <Svg width={plot} height={height} pointerEvents="none">
      <Defs>
        {series.map((s, k) => (
          <LinearGradient key={s.key} id={`fill${k}`} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={chartColor(dark, k, series.length)} stopOpacity={(dark ? 1.3 : 1) * (kind === "line" ? 0.16 : 0.24)} />
            <Stop offset="1" stopColor={chartColor(dark, k, series.length)} stopOpacity={0} />
          </LinearGradient>
        ))}
      </Defs>
      {g.ticks.map(({ v, y }) => (
        <Line key={v} x1={0} x2={plot} y1={y} y2={y} stroke={alpha(colors.ink, v === 0 ? 0.14 : 0.07)} strokeWidth={1} />
      ))}
      {kind === "bar" ? (
        <Bars model={model} g={g} />
      ) : (
        series.map((s, k) => {
          const color = chartColor(dark, k, series.length);
          const points = xs.map((x, i): Point | null => (Number.isFinite(ys[k]![i]!) ? { x, y: ys[k]![i]! } : null));
          // A stacked band is bounded by straight lines, and so many points draw their own curve.
          const smooth = !stacked && n <= 80;
          const alone = kind === "line" && series.length === 1;
          const fill = alone ? areaPath(points, yAt(g.lo), smooth) : kind !== "area" ? "" : stacked ? bandPath(points, xs.map((x, i) => ({ x, y: yAt(base(i, k)) }))) : areaPath(points, yAt(Math.max(g.lo, 0)), smooth);
          return (
            <G key={s.key}>
              {fill ? <Path d={fill} fill={stacked ? color : `url(#fill${k})`} fillOpacity={stacked ? 0.28 : 1} /> : null}
              {kind !== "scatter" ? <Path d={smooth ? smoothPath(points) : linePath(points)} stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" fill="none" /> : null}
              {kind === "scatter"
                ? points.map((p, i) => (p ? <Circle key={i} cx={p.x} cy={p.y} r={kind === "scatter" ? 4 : 2.5} fill={color} fillOpacity={kind === "scatter" ? 0.8 : 1} /> : null))
                : null}
            </G>
          );
        })
      )}
    </Svg>
  );
});

function Bars({ model: { series, stacked, names }, g }: { model: ChartModel; g: Geometry }) {
  const { dark } = useTheme();
  const { band, yAt, zero, top, base, value } = g;
  const side = series.length > 1 && !stacked;
  // Bars keep a finger's width at most: two bars across a phone are not two slabs.
  const group = Math.min(band * (side ? 0.7 : 0.54), side ? 20 * series.length : 32);
  const gap = side ? (band / series.length > 14 ? 4 : 2) : 0;
  const bar = Math.max(1, side ? (group - gap * (series.length - 1)) / series.length : group);
  return (
    <>
      {names.map((_, i) =>
        series.map((s, k) => {
          const v = stacked ? top(i, k) : value(i, k);
          if (!Number.isFinite(v) || (stacked && !value(i, k))) return null;
          const from = stacked ? yAt(base(i, k)) - (k > 0 ? 2 : 0) : zero;
          const y = yAt(v);
          const h = Math.max(1, Math.abs(from - y));
          const last = !stacked || series.slice(k + 1).every((_, j) => !value(i, k + 1 + j));
          const x = band * i + (band - group) / 2 + (side ? k * (bar + gap) : 0);
          const r = last ? Math.min(4, bar / 2, h / 2) : 0;
          // Round at the value, square on the baseline it grows from.
          return <Path key={`${i}:${s.key}`} d={barPath(x, Math.min(y, from), bar, h, r, v < 0 && !stacked)} fill={chartColor(dark, k, series.length)} />;
        }),
      )}
    </>
  );
}

function barPath(x: number, y: number, w: number, h: number, r: number, down: boolean): string {
  if (r <= 0) return `M${x} ${y}h${w}v${h}h${-w}Z`;
  return down
    ? `M${x} ${y}h${w}v${h - r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}Z`
    : `M${x} ${y + h}v${-(h - r)}a${r} ${r} 0 0 1 ${r} ${-r}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - r}Z`;
}

/** Clear space between two names on the axis. */
const NAME_GAP = 12;

/** The names under the plot, as many as stand clear of each other. Along a numeric axis they are round numbers. */
function XAxis({ names, numericX, g, bars }: { names: string[]; numericX: number[] | null; g: Geometry; bars: boolean }) {
  const { n, xs, plot, factor } = g;
  const leading = useLeading();
  const labels = useMemo(() => {
    const place = (name: string, x: number) => {
      const width = Math.min(120, textWidth(name, AXIS_FONT) * factor + 2);
      return { name, width, left: Math.max(0, Math.min(plot - width, x - width / 2)) };
    };
    const from = numericX?.[0] ?? 0;
    const to = numericX?.[n - 1] ?? 0;
    const all =
      numericX && n > 6 && to > from
        ? niceTicks(from, to, 4).filter((v) => v >= from && v <= to).map((v) => place(String(v), INSET + ((v - from) / (to - from)) * (plot - INSET * 2)))
        : names.map((name, i) => place(name, xs[i]!));
    if (bars && all.every((l) => l.width <= g.band - 6)) return { all, wraps: false };
    // Bars whose names fit in two lines keep every name.
    if (bars && names.length <= 8) return { all: all.map((l, i) => ({ ...l, width: g.band - 4, left: g.band * i + 2 })), wraps: true };
    // An even step, the last name always: what stands too close to it goes.
    const widest = Math.max(...all.map((l) => l.width));
    const slot = all.length > 1 ? (all[all.length - 1]!.left - all[0]!.left) / (all.length - 1) : plot;
    const step = Math.max(1, Math.ceil((widest + NAME_GAP) / Math.max(slot, 0.01)));
    const last = all[all.length - 1]!;
    return { all: all.filter((l, i) => l === last || (i % step === 0 && l.left + l.width + NAME_GAP <= last.left)), wraps: false };
  }, [names, numericX, xs, plot, factor, bars, g.band]);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: plot, height: (labels.wraps ? 32 : 16) * (leading ? 1.25 : 1), marginTop: 6 }}>
      {labels.all.map(({ name, width, left }, i) => (
        <T key={i} variant="caption" tone="muted" numberOfLines={labels.wraps ? 2 : 1} ellipsizeMode="clip" maxFontSizeMultiplier={1.3} style={[TABULAR, { position: "absolute", left: labels.wraps ? left : left - 4, width: labels.wraps ? width : width + 8, fontSize: AXIS_FONT, lineHeight: 16, textAlign: "center" }, leading]}>
          {name}
        </T>
      ))}
    </View>
  );
}

/** Names no column has room for, of one series: a row each, the name over its bar, so every name is read whole. */
function namesTooLong({ kind, series, names }: ChartModel, width: number, factor: number): boolean {
  if (kind !== "bar" || series.length !== 1 || names.length > 12 || series[0]!.values.some((v) => v < 0)) return false;
  const band = (width - 40) / Math.max(1, names.length);
  // Two short lines under a bar still read as its name; past that the chart turns on its side.
  return Math.max(...names.flatMap((name) => [textWidth(name, AXIS_FONT) / 2, ...name.split(/\s+/).map((word) => textWidth(word, AXIS_FONT))])) * factor > band - 4;
}

/** A test's or a file's name may break after its separators, not in the middle of a word. */
const breakable = (name: string) => name.replace(/(::|[/_.])(?=\w)/g, "$1\u200B");

function NamedBars(props: ChartProps) {
  const { dark } = useTheme();
  const { interactive } = useUi();
  const { active, point, pick } = useSelection(props);
  const { series, names, xKey } = props.model;
  const s = series[0]!;
  const max = Math.max(1e-9, ...s.values.filter(Number.isFinite));
  return (
    <View accessibilityLabel={`${s.key} by ${xKey}`} style={{ minWidth: 0 }}>
      {names.map((name, i) => (
        <PressRow
          key={i}
          bleed={8}
          disabled={!interactive}
          accessibilityRole="button"
          accessibilityLabel={`${name}, ${valueText(s, i)}`}
          accessibilityState={{ selected: i === active }}
          onPress={() => {
            if (i !== active) point(i);
            pick(i);
          }}
          style={{ minHeight: TARGET, justifyContent: "center", gap: 6, paddingVertical: 6 }}
        >
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: LEAD_GAP }}>
            <T variant="subhead" style={{ flex: 1, minWidth: 0 }}>
              {breakable(name)}
            </T>
            <T variant="subhead" style={[TABULAR, { fontWeight: "600" }]}>
              {valueText(s, i)}
            </T>
          </View>
          <View style={{ width: `${Math.max(1, ((s.values[i] || 0) / max) * 100)}%`, height: 8, borderRadius: 3, backgroundColor: chartColor(dark, 0, 1), opacity: active < 0 || active === i ? 1 : 0.35 }} />
        </PressRow>
      ))}
    </View>
  );
}

/** Past six parts the rest is one: more hues than that cannot be told apart. */
const SLICES = 6;

/** Shares of a whole: a ring with the total or the picked share in its middle, and a row per part with name and value. */
function Pie(props: ChartProps) {
  const { dark } = useTheme();
  const leading = useLeading();
  const { interactive } = useUi();
  const { active: picked, point, pick } = useSelection(props);
  const { series, names, xKey, height } = props.model;
  const s = series[0]!;
  const width = useWidth();
  const size = Math.min(height, 168, width);
  const { parts, total, cut } = useMemo(() => {
    const values = s.values.map((v) => Math.max(0, v || 0));
    const total = values.reduce((a, b) => a + b, 0) || 1;
    const cut = values.length > SLICES;
    const list = values.slice(0, cut ? SLICES - 1 : SLICES).map((value, i) => ({ name: names[i]!, value }));
    if (cut) list.push({ name: `${values.length - SLICES + 1} more`, value: values.slice(SLICES - 1).reduce((a, b) => a + b, 0) });
    let at = 0;
    const gap = list.length > 1 ? 1 / (size / 2) : 0;
    return {
      total,
      cut,
      parts: list.map((part) => {
        const start = at;
        const end = at + (part.value / total) * Math.PI * 2;
        at = end;
        return { ...part, end, share: `${Math.round((part.value / total) * 100)}%`, d: arcPath(size / 2, size / 2, size / 2, size * 0.395, start + gap, Math.max(start + gap, end - gap)) };
      }),
    };
  }, [s, names, size]);
  const active = picked < parts.length ? picked : -1;
  // What is folded together is nobody's: it takes the grey.
  const hue = (i: number) => (cut && i === parts.length - 1 ? UI_RING_REST[dark ? "dark" : "light"] : uiRingStep(dark ? "dark" : "light", i));
  const choose = (i: number) => {
    if (i === active || i < 0) return;
    point(i);
    pick(i);
  };
  const tap = Gesture.Tap()
    .enabled(interactive)
    .runOnJS(true)
    .onEnd((event) => {
      const dx = event.x - size / 2;
      const dy = event.y - size / 2;
      const r = Math.hypot(dx, dy);
      if (r > size / 2 || r < size * 0.2) return;
      const angle = (Math.atan2(dx, -dy) + Math.PI * 2) % (Math.PI * 2);
      choose(parts.findIndex((part) => angle <= part.end));
    });
  const middle = active >= 0 ? parts[active]!.share : s.unit === "%" ? "" : uiWithUnit(total, s.unit);
  const beside = width >= size + 24 + 240;
  return (
    <View style={{ flexDirection: beside ? "row" : "column", alignItems: beside ? "center" : "stretch", gap: beside ? 28 : 12, minWidth: 0 }}>
      <GestureDetector gesture={tap}>
        <View accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={{ width: size, height: size, alignSelf: "center" }}>
          <Svg width={size} height={size} pointerEvents="none">
            {parts.map((part, i) => (
              <Path key={i} d={part.d} fill={hue(i)} opacity={active < 0 || active === i ? 1 : 0.35} />
            ))}
          </Svg>
          <View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, width: size, height: size, alignItems: "center", justifyContent: "center" }}>
            <T variant="headline" maxFontSizeMultiplier={1.3} style={[TABULAR, leading]}>
              {middle}
            </T>
            {middle ? <T variant="caption" tone="secondary" numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ maxWidth: size * 0.62 }}>{active >= 0 ? parts[active]!.name : "Total"}</T> : null}
          </View>
        </View>
      </GestureDetector>
      <View accessibilityLabel={`${s.key} by ${xKey}, shares of ${uiWithUnit(total, s.unit)}`} style={beside ? { flex: 1, minWidth: 0 } : undefined}>
        {parts.map((part, i) => (
          <View key={i}>
            <PressRow
              bleed={8}
              disabled={!interactive}
              accessibilityRole="button"
              accessibilityLabel={`${part.name}, ${uiWithUnit(part.value, s.unit)}, ${part.share}`}
              accessibilityState={{ selected: i === active }}
              onPress={() => choose(i)}
              style={{ flexDirection: "row", alignItems: "center", gap: LEAD_GAP, minHeight: TARGET - 4 }}
            >
              <Swatch color={hue(i)} />
              <T variant="subhead" numberOfLines={2} style={{ flex: 1, fontWeight: i === active ? "600" : "400" }}>
                {part.name}
              </T>
              {s.unit !== "%" ? (
                <T variant="subhead" tone="secondary" style={TABULAR}>
                  {uiWithUnit(part.value, s.unit)}
                </T>
              ) : null}
              <T variant="subhead" style={[TABULAR, { minWidth: 44, textAlign: "right", fontWeight: "500" }]}>
                {part.share}
              </T>
            </PressRow>
          </View>
        ))}
      </View>
    </View>
  );
}
