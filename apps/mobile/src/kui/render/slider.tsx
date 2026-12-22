// `Slider`: the label and the value it sets on one line, the track under them on the block's own edges.
//
//   Servings                      4 people
//   ━━━━━━━━━━◯──────────────────────────     track 4, thumb 26, target 48
//
// Everything that moves is on the UI thread: the thumb answers touch-down (grows 8 %), keeps the finger's grip while it
// drags and lands on the step it was over. The block hears the value at most every 50 ms and once on release; its
// answer then stands, so a block that clamps pulls the thumb back. A drag that starts off the thumb brings the thumb to
// the finger in 120 ms rather than in one jump.
import { memo, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { UiElement } from "../../../../../packages/kybern-client/src/ui/contract.ts";
import { DURATION, EASE_OUT, RECOIL, SELECT } from "../../components/liquid/motion";
import { haptics } from "../../ui/haptics";
import { T } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";
import { shapeColor, useLines, useUi } from "./context";
import { fingerPan, useFinger, useLatest } from "./gesture";
import { useOptimistic, useSend, useThrottled } from "./optimistic";
import { num, str } from "./props";
import { TARGET } from "./surface";

const TRACK = 4;
const THUMB = 26;
/** Ticks closer together than this run into one buzz (a slider over the days of a year). */
const TICK_MS = 45;

/** `format`: `"{value} min"`-style text for the value; a format without the placeholder is the block's own words. */
export function formatValue(value: number, format: string | undefined): string {
  const shown = Number.isInteger(value) ? value.toLocaleString("en-US") : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return format ? (/\{(value)?\}/.test(format) ? format.replace(/\{(value)?\}/g, shown) : format) : shown;
}

let ticked = 0;
export function tick() {
  const now = Date.now();
  if (now - ticked < TICK_MS) return;
  ticked = now;
  haptics.select();
}

export const Slider = memo(function Slider({ node }: { node: UiElement }) {
  const { colors, dark } = useTheme();
  const { track } = useLines();
  const { interactive } = useUi();
  const send = useSend(node, "onChange");
  const min = num(node.props, "min", 0);
  const max = Math.max(min + 1e-9, num(node.props, "max", 100));
  const step = Math.max((max - min) / 1000, num(node.props, "step", 1) || 1);
  const stops = Math.max(1, Math.round((max - min) / step));
  const { value, show, until } = useOptimistic(num(node.props, "value", min));
  const index = Math.round((Math.min(max, Math.max(min, value)) - min) / step);
  const label = str(node.props, "label");
  const shown = formatValue(value, str(node.props, "format"));
  const [width, setWidth] = useState(0);
  const span = Math.max(0, width - THUMB);
  const x = useSharedValue(0);
  const held = useSharedValue(1);
  /** What is left of the way from the thumb to the finger. */
  const reach = useSharedValue(0);
  const grip = useSharedValue(0);
  const dragging = useSharedValue(false);
  /** The finger lifted and its value has not been handled yet. */
  const landing = useSharedValue(false);
  const last = useSharedValue(index);
  const placed = useSharedValue(0);
  const finger = useFinger();

  useEffect(() => {
    // On a busy phone the steps of a drag are still being handled after it ended: only its last one may move the thumb.
    if (dragging.get() || landing.get() || !span) return;
    last.set(index);
    const at = (index / stops) * span;
    // The first placement, and one at a new width, lands without travel.
    x.set(placed.get() === span ? withSpring(at, SELECT) : at);
    placed.set(span);
  }, [index, stops, span, x, last, dragging, landing, placed]);

  const throttled = useThrottled((next) => send(next));
  const change = (i: number, done: boolean) => {
    const next = Number((min + i * step).toFixed(6));
    show(next);
    const sent = throttled(next, done);
    // A drag holds the reader's value until it ends; the answer to its last value settles it.
    if (done && sent) until(sent);
  };
  const cross = useLatest((i) => {
    tick();
    change(i, false);
  });
  const release = (i: number) => {
    landing.set(false);
    change(i, true);
  };

  const gesture = useMemo(() => {
    const at = (i: number) => {
      "worklet";
      return (i / stops) * span;
    };
    const follow = (fx: number) => {
      "worklet";
      const next = Math.max(0, Math.min(span, fx + grip.get()));
      x.set(next);
      const i = span ? Math.round((next / span) * stops) : 0;
      if (i === last.get()) return;
      last.set(i);
      cross(i);
    };
    const pan = fingerPan(finger, {
      down: () => {
        "worklet";
        held.set(withSpring(1.08, SELECT));
      },
      start: (fx) => {
        "worklet";
        dragging.set(true);
        const thumb = x.get() + reach.get();
        const near = Math.abs(fx - (thumb + THUMB / 2)) <= THUMB;
        grip.set(near ? thumb - fx : -THUMB / 2);
        reach.set(near ? 0 : thumb - Math.max(0, Math.min(span, fx - THUMB / 2)));
        reach.set(withTiming(0, { duration: DURATION.press, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
        follow(fx);
      },
      move: follow,
      end: () => {
        "worklet";
        const i = last.get();
        landing.set(true);
        x.set(withSpring(at(i), SELECT));
        scheduleOnRN(release, i);
      },
      settle: () => {
        "worklet";
        dragging.set(false);
        held.set(withSpring(1, RECOIL));
      },
    }).enabled(interactive);
    const tap = Gesture.Tap()
      .enabled(interactive)
      .maxDuration(600)
      .onEnd((event) => {
        "worklet";
        const i = span ? Math.round((Math.max(0, Math.min(span, event.x - THUMB / 2)) / span) * stops) : 0;
        x.set(withSpring(at(i), SELECT));
        if (i !== last.get()) scheduleOnRN(tick);
        last.set(i);
        scheduleOnRN(release, i);
      });
    return Gesture.Race(pan, tap);
  }, [span, stops, min, step, interactive, throttled]);

  // The filled part slides in from the track's start, clipped by it: a drag moves two layers and lays out nothing.
  // Neither shows until it has its place, which is set a moment after the width is known.
  const fill = useAnimatedStyle(() => ({ opacity: placed.get() ? 1 : 0, transform: [{ translateX: x.get() + reach.get() + THUMB / 2 - width }] }), [width]);
  const thumb = useAnimatedStyle(() => ({ opacity: placed.get() ? 1 : 0, transform: [{ translateX: x.get() + reach.get() }, { scale: held.get() }] }));
  return (
    <View style={{ minWidth: 0 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", columnGap: 12 }}>
        {label ? (
          <T variant="label" style={{ flexShrink: 1 }}>
            {label}
          </T>
        ) : null}
        {/* "Servings: 4" has said it. */}
        {label?.endsWith(` ${shown}`) ? null : (
          <T variant="subhead" tone="secondary" style={{ fontVariant: ["tabular-nums"], fontWeight: "500" }}>
            {shown}
          </T>
        )}
      </View>
      <GestureDetector gesture={gesture}>
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={label ?? "Value"}
          accessibilityValue={{ text: shown }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => {
            // A step of a long range is too small to be heard: a twentieth of it at least.
            const by = Math.max(1, Math.round(stops / 20)) * (event.nativeEvent.actionName === "increment" ? 1 : -1);
            const i = Math.max(0, Math.min(stops, index + by));
            if (interactive && i !== index) release(i);
          }}
          onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
          style={{ height: TARGET, marginBottom: -(TARGET - THUMB) / 2 + 4 }}
        >
          <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: (TARGET - TRACK) / 2, height: TRACK, borderRadius: TRACK / 2, overflow: "hidden", backgroundColor: track }}>
            <Animated.View style={[{ flex: 1, borderRadius: TRACK / 2, backgroundColor: shapeColor(colors, "accent", dark) }, fill]} />
          </View>
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                left: 0,
                top: (TARGET - THUMB) / 2,
                width: THUMB,
                height: THUMB,
                borderRadius: THUMB / 2,
                backgroundColor: dark ? colors.prominent : colors.surface,
                boxShadow: dark ? "0 1px 4px #00000066" : "0 2px 6px #0000002E, 0 0 0 0.5px #00000014",
              },
              thumb,
            ]}
          />
        </View>
      </GestureDetector>
    </View>
  );
});
