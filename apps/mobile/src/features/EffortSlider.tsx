// The effort slider at the foot of the model sheet: a capsule track with one dot
// per supported effort, an accent fill up to the thumb and a white thumb with a
// soft shadow.
//
//   ( ●  ●  ◯────●  ●  ● )      track 30 pt, thumb 34 pt, dots 6 pt
//
// Drag the thumb (or from anywhere on the track) or tap a dot. A drag follows the
// finger, ticks a selection haptic at each detent it crosses, and on release
// projects the finger's velocity (`projectedStep`) to choose the detent, then
// springs there on RECOIL carrying that velocity (momentum, a little recoil). A
// tap carries no energy: SELECT, critically damped. The thumb grows 8 % while
// held; on Android it also stretches along its travel with the drag's speed (the
// liquid-gooey weight), settling back with the same recoil. Reduce Motion: every
// spring jumps (ReduceMotion.System). VoiceOver/TalkBack adjust it one step at a
// time (`adjustable`).
import { useEffect, useState } from "react";
import { Platform, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { RECOIL, SELECT, withMomentum } from "../components/liquid/motion";
import { haptics } from "../ui/haptics";
import { radius, useTheme } from "../ui/theme";
import { nearestStep, projectedStep, stepPosition } from "./effortSliderModel";

const TRACK = 22;
const THUMB = 26;
const DOT = 5;
/** Room above and below the track so the thumb and its shadow aren't cut. */
const HEIGHT = 30;
/** Grows the 30 pt row to a 44 pt target. */
const SLOP = { top: 7, bottom: 7 };
const ANDROID = Platform.OS === "android";

function Dot({ index, count, span, x }: { index: number; count: number; span: number; x: SharedValue<number> }) {
  const { colors } = useTheme();
  const center = stepPosition(index, count, span) + THUMB / 2;
  const lit = useAnimatedStyle(() => ({ opacity: x.get() + THUMB / 2 >= center - 1 ? 1 : 0 }));
  const dot = { position: "absolute" as const, left: center - DOT / 2, top: (HEIGHT - DOT) / 2, width: DOT, height: DOT, borderRadius: DOT / 2 };
  return (
    <>
      <View pointerEvents="none" style={[dot, { backgroundColor: colors.muted }]} />
      <Animated.View pointerEvents="none" style={[dot, { backgroundColor: colors.onAccent }, lit]} />
    </>
  );
}

export function EffortSlider({
  steps,
  index,
  labelFor,
  onChange,
  onPreview,
  isDefault = false,
  disabled,
}: {
  /** The supported efforts, in order (`effortSteps`). */
  steps: readonly string[];
  /** The step the thumb shows. */
  index: number;
  labelFor: (effort: string) => string;
  onChange: (effort: string) => void;
  /** The detent under the finger while dragging (null when released), for a live label. */
  onPreview?: (effort: string | null) => void;
  /** The thumb shows the model's default, not a chosen effort: landing on it still commits. */
  isDefault?: boolean;
  disabled?: boolean;
}) {
  const { colors, dark } = useTheme();
  const [width, setWidth] = useState(0);
  const count = steps.length;
  const span = Math.max(0, width - THUMB);
  const x = useSharedValue(0);
  const grab = useSharedValue(1);
  const stretch = useSharedValue(1);
  const dragging = useSharedValue(false);
  const last = useSharedValue(index);
  const start = useSharedValue(0);

  // A change from outside (reset, another model) moves the thumb without a finger.
  useEffect(() => {
    last.set(index);
    if (!dragging.get()) x.set(span ? withSpring(stepPosition(index, count, span), SELECT) : 0);
  }, [index, count, span, x, last, dragging]);

  const commit = (next: number) => {
    onPreview?.(null);
    const effort = steps[next];
    if (effort !== undefined && (next !== index || isDefault)) onChange(effort);
  };
  const tick = (step: number) => {
    haptics.select();
    onPreview?.(steps[step] ?? null);
  };

  const pan = Gesture.Pan()
    .enabled(!disabled && count > 1)
    .hitSlop(SLOP)
    .activeOffsetX([-4, 4])
    .failOffsetY([-12, 12])
    .onBegin((event) => {
      // From the thumb the drag is relative; from elsewhere on the track the thumb jumps under the finger.
      const onThumb = Math.abs(event.x - (x.get() + THUMB / 2)) <= THUMB;
      start.set(onThumb ? x.get() - event.x : -THUMB / 2);
      grab.set(withSpring(1.08, SELECT));
    })
    .onStart(() => {
      dragging.set(true);
    })
    .onUpdate((event) => {
      const next = Math.max(0, Math.min(span, event.x + start.get()));
      x.set(next);
      if (ANDROID) stretch.set(1 + Math.min(0.16, Math.abs(event.velocityX) / 4000));
      const step = nearestStep(next, count, span);
      if (step !== last.get()) {
        last.set(step);
        scheduleOnRN(tick, step);
      }
    })
    .onEnd((event) => {
      const target = projectedStep(x.get(), event.velocityX, count, span);
      x.set(withSpring(stepPosition(target, count, span), withMomentum(RECOIL, event.velocityX)));
      if (target !== last.get()) scheduleOnRN(tick, target);
      last.set(target);
      scheduleOnRN(commit, target);
    })
    .onFinalize(() => {
      dragging.set(false);
      grab.set(withSpring(1, RECOIL));
      stretch.set(withSpring(1, RECOIL));
    });
  const tap = Gesture.Tap()
    .enabled(!disabled && count > 1)
    .hitSlop(SLOP)
    .onEnd((event) => {
      const target = nearestStep(event.x - THUMB / 2, count, span);
      x.set(withSpring(stepPosition(target, count, span), SELECT));
      if (target !== last.get()) scheduleOnRN(tick, target);
      last.set(target);
      scheduleOnRN(commit, target);
    });
  const gesture = Gesture.Race(pan, tap);

  const fill = useAnimatedStyle(() => ({ width: x.get() + THUMB / 2 + TRACK / 2 - 2 }));
  const thumb = useAnimatedStyle(() => ({
    transform: [{ translateX: x.get() }, { scaleX: grab.get() * stretch.get() }, { scaleY: grab.get() / Math.sqrt(stretch.get()) }],
  }));
  const current = steps[index];
  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Reasoning effort"
        accessibilityValue={{ text: isDefault || !current ? "Default" : labelFor(current) }}
        accessibilityState={{ disabled: !!disabled }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(event) => {
          const next = index + (event.nativeEvent.actionName === "increment" ? 1 : -1);
          if (next >= 0 && next < count) onChange(steps[next]!);
        }}
        onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
        style={{ height: HEIGHT, justifyContent: "center", opacity: disabled ? 0.5 : 1 }}
      >
        {/* The track, as wide as the thumb's travel plus its round ends. */}
        <View
          pointerEvents="none"
          style={{ position: "absolute", left: 0, right: 0, top: (HEIGHT - TRACK) / 2, height: TRACK, borderRadius: radius.full, backgroundColor: colors.line, overflow: "hidden" }}
        >
          <Animated.View style={[{ height: TRACK, borderRadius: radius.full, backgroundColor: colors.accent }, fill]} />
        </View>
        {width > 0 && steps.map((step, i) => <Dot key={step} index={i} count={count} span={span} x={x} />)}
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              left: 0,
              top: (HEIGHT - THUMB) / 2,
              width: THUMB,
              height: THUMB,
              borderRadius: THUMB / 2,
              opacity: width ? 1 : 0,
              backgroundColor: dark ? colors.prominent : colors.surface,
              boxShadow: dark ? "0 1px 4px #00000066" : "0 2px 6px #0000002E, 0 0 0 0.5px #0000000F",
            },
            thumb,
          ]}
        />
      </View>
    </GestureDetector>
  );
}
