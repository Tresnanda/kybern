// The segmented control of a block (`Segmented`, `Tabs`), drawn as the app's own (`ui/Segmented`): a capsule track and a
// raised thumb. What a block adds: the thumb can be dragged (it holds to the finger on the UI thread, ticks as it
// crosses a segment and lands on the one it is over), a segment answers touch-down, and labels that do not fit side by
// side keep their words and scroll instead of being cut.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { DURATION, EASE_OUT, RECOIL, SELECT } from "../../components/liquid/motion";
import { T } from "../../ui/primitives";
import { radius, useTheme } from "../../ui/theme";
import { alpha, useDepth, useTextFactor, useWidth } from "./context";
import { fingerPan, useFinger, useLatest } from "./gesture";
import { CONTROL_MAX, textWidth } from "./metrics";
import { tick } from "./slider";

const PAD = 3;
const GAP = 2;
const HEIGHT = 34;
const LABEL_PAD = 14;
/** Grows the 40 pt track to a 48 pt target. */
const SLOP = { top: 4, bottom: 4 };

/** What to add to each segment so the edge at `room` falls inside a label. */
function peek(needs: readonly number[], room: number): number {
  let at = PAD;
  for (let i = 0; i < needs.length; i++) {
    const need = needs[i]!;
    const middle = at + need / 2;
    // The edge is well inside this label already, or widening the ones before it by a little puts it there.
    if (room < at + need - LABEL_PAD && room > at + LABEL_PAD * 2) return 0;
    if (room >= middle && room < at + need + GAP + LABEL_PAD * 2) return (room - middle) / (i + 0.5);
    at += need + GAP;
  }
  return 0;
}

export interface Segment {
  key: string;
  label: string;
}

/** `index` −1: none is chosen. There is no thumb until one is, and it appears where it was picked. */
export const Segments = memo(function Segments({ segments, index, onChange, label, role, disabled = false }: { segments: readonly Segment[]; index: number; onChange: (index: number) => void; label: string; role: "tab" | "radio"; disabled?: boolean }) {
  const { colors, dark } = useTheme();
  // Inside a card the track is a wash of the ink: the page's own grey has no edge there.
  const ground = useDepth() > 0 ? alpha(colors.ink, dark ? 0.1 : 0.06) : colors.raised;
  const full = useWidth();
  const factor = useTextFactor();
  const [measured, setMeasured] = useState(0);
  const count = Math.max(1, segments.length);
  const needs = segments.map((s) => Math.ceil(textWidth(s.label, 13, true) * factor) + LABEL_PAD * 2);
  // On a wide reply the segments stay together, unless their words need the width.
  const room = needs.reduce((sum, need) => sum + need + GAP, PAD * 2) <= CONTROL_MAX ? Math.min(full, CONTROL_MAX) : full;
  const inner = (measured || room) - PAD * 2 - GAP * (count - 1);
  const equal = Math.max(...needs) - LABEL_PAD <= inner / count;
  // Labels of uneven length that do not fit equal shares may still all fit at their own widths.
  const spare = (inner - needs.reduce((sum, need) => sum + need, 0)) / count;
  const scrolls = !equal && spare < -LABEL_PAD;
  // The last label in sight is cut through its middle, or the track would look complete.
  const wider = scrolls ? peek(needs, room) : 0;
  const cells = useMemo(() => {
    let at = PAD;
    return needs.map((need) => {
      const cell = { x: at, w: scrolls ? need + wider : equal ? inner / count : need + spare };
      at += cell.w + GAP;
      return cell;
    });
  }, [needs.join(","), inner, count, equal, spare, scrolls, wider]);
  const total = cells.reduce((sum, c) => sum + c.w + GAP, PAD * 2 - GAP);
  const height = Math.max(HEIGHT, Math.round(19 * factor) + 12);

  const [over, setOver] = useState<number | null>(null);
  const shown = over ?? index;
  const x = useSharedValue(cells[index]?.x ?? PAD);
  const w = useSharedValue(cells[index]?.w ?? 0);
  const held = useSharedValue(1);
  const reach = useSharedValue(0);
  const grip = useSharedValue(0);
  const pressed = useSharedValue(-1);
  const last = useSharedValue(index);
  const dragging = useSharedValue(false);
  const laid = useSharedValue("");
  const finger = useFinger();
  const shape = `${cells.map((c) => Math.round(c.x)).join()}:${Math.round(total)}`;

  useEffect(() => {
    last.set(index);
    const cell = cells[index];
    if (dragging.get()) return;
    if (!cell) {
      laid.set("");
      return;
    }
    // The first placement, a pick after none and a new width land without travel; a new value travels.
    const travel = laid.get() === shape;
    laid.set(shape);
    x.set(travel ? withSpring(cell.x, SELECT) : cell.x);
    w.set(travel ? withSpring(cell.w, SELECT) : cell.w);
  }, [index, shape]);

  /** Where the track stands with a segment in the middle, as far as it scrolls. */
  const centred = (i: number) => Math.max(0, Math.min(total - room, (cells[i]?.x ?? 0) + (cells[i]?.w ?? 0) / 2 - room / 2));
  const scroller = useRef<ScrollView>(null);
  const [start] = useState(() => ({ x: centred(index), y: 0 }));
  const reduced = useReducedMotion();
  const drawn = useRef(false);
  useEffect(() => {
    if (drawn.current) scroller.current?.scrollTo({ x: centred(index), animated: !reduced });
    drawn.current = true;
  }, [index]);

  const cross = useLatest((i) => {
    tick();
    setOver(i);
  });
  const commit = (i: number) => {
    setOver(null);
    if (i !== index) onChange(i);
  };

  const gesture = useMemo(() => {
    const nearest = (at: number) => {
      "worklet";
      let best = 0;
      for (let i = 0; i < cells.length; i++) if (at >= cells[i]!.x - GAP / 2) best = i;
      return best;
    };
    const first = cells[0]?.x ?? 0;
    const end = cells[cells.length - 1]?.x ?? 0;
    const follow = (fx: number) => {
      "worklet";
      const at = Math.max(first, Math.min(end, fx + grip.get()));
      x.set(at);
      const i = nearest(at + w.get() / 2);
      if (i === last.get()) return;
      last.set(i);
      cross(i);
    };
    const tap = Gesture.Tap()
      .enabled(!disabled)
      .hitSlop(SLOP)
      .maxDuration(600)
      .onBegin((event) => {
        "worklet";
        pressed.set(nearest(event.x));
      })
      .onEnd((event) => {
        "worklet";
        const i = nearest(event.x);
        if (i === last.get()) return;
        const from = last.get();
        last.set(i);
        x.set(from < 0 ? cells[i]!.x : withSpring(cells[i]!.x, SELECT));
        w.set(from < 0 ? cells[i]!.w : withSpring(cells[i]!.w, SELECT));
        scheduleOnRN(tick);
        scheduleOnRN(commit, i);
      })
      .onFinalize(() => {
        "worklet";
        pressed.set(-1);
      });
    // A track that scrolls is dragged to scroll it.
    if (scrolls) return tap;
    const pan = fingerPan(finger, {
      down: (fx) => {
        "worklet";
        if (nearest(fx) === last.get()) held.set(withSpring(0.96, SELECT));
      },
      start: (fx) => {
        "worklet";
        dragging.set(true);
        if (last.get() < 0) {
          x.set(cells[nearest(fx)]!.x);
          w.set(cells[nearest(fx)]!.w);
        }
        const thumb = x.get();
        const on = fx >= thumb && fx <= thumb + w.get();
        const under = Math.max(first, Math.min(end, fx - w.get() / 2));
        grip.set(on ? thumb - fx : -w.get() / 2);
        reach.set(on ? 0 : thumb - under);
        reach.set(withTiming(0, { duration: DURATION.press, easing: EASE_OUT, reduceMotion: ReduceMotion.System }));
        follow(fx);
      },
      move: follow,
      end: () => {
        "worklet";
        x.set(withSpring(cells[Math.max(0, last.get())]!.x, SELECT));
        if (last.get() >= 0) scheduleOnRN(commit, last.get());
      },
      settle: () => {
        "worklet";
        dragging.set(false);
        held.set(withSpring(1, RECOIL));
      },
    })
      .hitSlop(SLOP)
      .enabled(!disabled);
    return Gesture.Race(pan, tap);
  }, [cells, scrolls, disabled, index, onChange]);

  const thumb = useAnimatedStyle(() => ({ opacity: last.get() < 0 ? 0 : 1, width: w.get(), transform: [{ translateX: x.get() + reach.get() }, { scale: held.get() }] }));
  const track = (
    <GestureDetector gesture={gesture}>
      <View
        accessibilityRole={role === "tab" ? "tablist" : "radiogroup"}
        accessibilityLabel={label}
        onLayout={scrolls ? undefined : (event) => setMeasured(Math.round(event.nativeEvent.layout.width))}
        style={{ flexDirection: "row", width: scrolls ? total : undefined, maxWidth: scrolls ? undefined : room, padding: PAD, gap: GAP, borderRadius: radius.full, backgroundColor: scrolls ? undefined : ground }}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: PAD,
              left: 0,
              height,
              borderRadius: radius.full,
              backgroundColor: dark ? "#454545" : colors.surface,
              boxShadow: dark ? undefined : "0 1px 3px #0000001f, 0 1px 1px #0000000a",
            },
            thumb,
          ]}
        />
        {segments.map((segment, i) => (
          <SegmentLabel key={segment.key} index={i} pressed={pressed} label={segment.label} selected={i === shown} role={role} width={cells[i]!.w} height={height} onSelect={() => !disabled && commit(i)} />
        ))}
      </View>
    </GestureDetector>
  );
  if (!scrolls) return track;
  return (
    <ScrollView
      ref={scroller}
      contentOffset={start}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0, borderRadius: radius.full, backgroundColor: ground }}
    >
      {track}
    </ScrollView>
  );
});

function SegmentLabel({ index, pressed, label, selected, role, width, height, onSelect }: { index: number; pressed: SharedValue<number>; label: string; selected: boolean; role: "tab" | "radio"; width: number; height: number; onSelect: () => void }) {
  const dim = useAnimatedStyle(() => ({ opacity: pressed.get() === index && !selected ? 0.5 : 1 }));
  return (
    <Animated.View
      accessible
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={role === "tab" ? { selected } : { checked: selected, selected }}
      accessibilityActions={[{ name: "activate" }]}
      onAccessibilityAction={onSelect}
      onAccessibilityTap={onSelect}
      style={[{ width, height, alignItems: "center", justifyContent: "center", paddingHorizontal: 4 }, dim]}
    >
      <T variant="caption" tone={selected ? "ink" : "secondary"} numberOfLines={1} style={{ fontVariant: ["tabular-nums"], fontWeight: selected ? "600" : "500" }}>
        {label}
      </T>
    </Animated.View>
  );
}
