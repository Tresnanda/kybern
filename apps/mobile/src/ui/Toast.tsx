// Toast: a short notice above the home indicator, with at most one action
// ("Note deleted · Undo", "ADE-14 started · Open"), drawn as September's
// UndoBar/TaskToast: an ink capsule with inverse text that fades in and out.
// Use `showToast()` from anywhere; screens with their own toast state render
// `<Toast>` directly. The surface lives in `toastSurface`, one place to restyle.
import { useEffect, useSyncExternalStore } from "react";
import { View, type ViewStyle } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon, T, Tap, type IconName } from "./primitives";
import { useTheme, type Colors } from "./theme";

export type ToastAction = { title: string; icon?: IconName; onPress: () => void };

/** The toast's capsule. */
const toastSurface = (colors: Colors, action: boolean): ViewStyle => ({
  width: "100%",
  maxWidth: 520,
  minHeight: 52,
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  paddingStart: 18,
  paddingEnd: action ? 6 : 18,
  borderRadius: 18,
  backgroundColor: colors.ink,
});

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
  const insets = useSafeAreaInsets();
  return (
    <Animated.View
      pointerEvents="box-none"
      entering={FadeIn.duration(160)}
      exiting={FadeOut.duration(120)}
      style={{
        position: "absolute",
        start: 16,
        end: 16,
        bottom: insets.bottom + 12 + bottom,
        alignItems: "center",
      }}
    >
      <View
        accessibilityLiveRegion="polite"
        accessibilityRole="alert"
        style={toastSurface(colors, !!action)}
      >
        <T
          variant="label"
          tone="inverse"
          numberOfLines={2}
          style={{ flex: 1, fontVariant: ["tabular-nums"] }}
        >
          {text}
        </T>
        {action && (
          <Tap
            label={action.title}
            onPress={action.onPress}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12 }}
          >
            {action.icon && <Icon name={action.icon} size={15} color={colors.inverse} />}
            <T variant="label" tone="inverse">
              {action.title}
            </T>
          </Tap>
        )}
      </View>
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

/** Mount once at the root. */
export function ToastHost() {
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
    <View pointerEvents="box-none" style={{ position: "absolute", top: 0, bottom: 0, start: 0, end: 0 }}>
      <Toast
        key={notice.id}
        text={notice.text}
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
    </View>
  );
}
