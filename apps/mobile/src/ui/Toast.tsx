// Toast: a short notice above the home indicator, with at most one action
// ("Note deleted · Undo", "ADE-14 started · Open"): a floating glass capsule
// (`ui/glass` GlassSurface: Liquid Glass on iOS 26, blur on older iOS, an
// opaque surface on Android and with Reduce Transparency) with ink text and the
// action as a well pill. It rises a few points from the bottom edge as it
// arrives and sinks back as it leaves (`glassEntering`): Liquid Glass does not
// draw near opacity 0, so a plain fade left the capsule invisible.
// Use `showToast()` from anywhere; screens with their own toast state render
// `<Toast>` directly. The capsule's layout lives in `toastSurface`.
import { useEffect, useSyncExternalStore } from "react";
import type { ViewStyle } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GlassSurface } from "./glass/GlassSurface";
import { glassEntering, glassExiting } from "./glass/motion";
import { useGlass } from "./glass/useGlass";
import { Icon, T, Tap, type IconName } from "./primitives";
import { useTheme } from "./theme";

export type ToastAction = {
  title: string;
  /** The spoken name when the title alone loses detail ("Undo" → "Undo delete"). */
  label?: string;
  icon?: IconName;
  onPress: () => void;
};

/** Half the resting height: a pill on one line, a card on more. */
const TOAST_RADIUS = 26;
/** The toast capsule's layout; the material is the kit's GlassSurface. */
const toastSurface = (action: boolean): ViewStyle => ({
  width: "100%",
  maxWidth: 520,
  minHeight: 52,
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  paddingVertical: 6,
  paddingStart: 20,
  paddingEnd: action ? 6 : 20,
});

/** Between the safe area and a toast with nothing under it. */
const EDGE_GAP = 12;

/** The toast surface. It leaves on its own, or when its action runs. */
export function Toast({
  text,
  action,
  bottom = 0,
}: {
  text: string;
  action?: ToastAction;
  /** Kept for callers; the toast leaves on its timer or its action. */
  onDismiss?: () => void;
  /** Extra space above the safe area (a bottom bar's height). */
  bottom?: number;
}) {
  const { colors } = useTheme();
  const glass = useGlass();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  return (
    <Animated.View
      pointerEvents="box-none"
      entering={glassEntering({ from: "below", reduced })}
      exiting={glassExiting({ from: "below", reduced })}
      style={{
        position: "absolute",
        start: 16,
        end: 16,
        bottom: insets.bottom + EDGE_GAP + bottom,
        alignItems: "center",
      }}
    >
      <GlassSurface
        radius={TOAST_RADIUS}
        accessibilityLiveRegion="polite"
        accessibilityRole="alert"
        style={toastSurface(!!action)}
      >
        <T
          variant="label"
          numberOfLines={6}
          style={{ flex: 1, paddingVertical: 4, fontVariant: ["tabular-nums"] }}
        >
          {text}
        </T>
        {action && (
          <Tap
            label={action.label ?? action.title}
            onPress={action.onPress}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              minHeight: 40,
              paddingHorizontal: 14,
              borderRadius: 20,
              backgroundColor: glass.tokens.well,
            }}
            hitSlop={{ top: 2, bottom: 2 }}
          >
            {action.icon && <Icon name={action.icon} size={15} color={colors.ink} />}
            <T variant="label">{action.title}</T>
          </Tap>
        )}
      </GlassSurface>
    </Animated.View>
  );
}

type Notice = { id: number; text: string; action?: ToastAction; ms: number };
let current: Notice | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** App-wide toast: "Thread archived · Undo", "Branch name copied". Replaces the visible one. */
export function showToast(text: string, action?: ToastAction, ms = 4000) {
  clearTimeout(timer);
  current = { id: ++seq, text, action, ms };
  emit();
  timer = setTimeout(dismissToast, ms);
}
export function dismissToast() {
  clearTimeout(timer);
  timer = undefined;
  if (!current) return;
  current = null;
  emit();
}

/** The bars a page floats at its bottom edge (the composer and what is stacked on it), the page in front last. */
const bars: { height: number }[] = [];
const barListeners = new Set<() => void>();
const barHeight = () => bars.at(-1)?.height ?? 0;
/** While `on`, app-wide toasts stand above a bottom bar of this height, on the keyboard too. */
export function useToastClearance(height: number, on: boolean) {
  useEffect(() => {
    if (!on) return;
    const bar = { height };
    bars.push(bar);
    barListeners.forEach((listener) => listener());
    return () => {
      bars.splice(bars.indexOf(bar), 1);
      barListeners.forEach((listener) => listener());
    };
  }, [height, on]);
}
const subscribeBars = (listener: () => void) => {
  barListeners.add(listener);
  return () => void barListeners.delete(listener);
};
/** Between a bar and the toast above it. */
const BAR_GAP = 8;

/** Mount once at the root. */
export function ToastHost() {
  const insets = useSafeAreaInsets();
  const bar = useSyncExternalStore(subscribeBars, barHeight);
  const keyboard = useReanimatedKeyboardAnimation();
  const ride = useAnimatedStyle(() => ({ transform: [{ translateY: bar ? keyboard.height.get() : 0 }] }), [bar]);
  const notice = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
  useEffect(() => () => clearTimeout(timer), []);
  if (!notice) return null;
  return (
    <Animated.View pointerEvents="box-none" style={[{ position: "absolute", top: 0, bottom: 0, start: 0, end: 0 }, ride]}>
      <Toast
        key={notice.id}
        text={notice.text}
        bottom={bar ? Math.max(0, bar + BAR_GAP - insets.bottom - EDGE_GAP) : 0}
        action={
          notice.action && {
            ...notice.action,
            onPress: () => {
              dismissToast();
              notice.action!.onPress();
            },
          }
        }
        onDismiss={dismissToast}
      />
    </Animated.View>
  );
}
