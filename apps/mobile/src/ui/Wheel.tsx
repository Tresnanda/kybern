// A picker wheel: one column of values that snaps to a centre row, for a time of day or a date, so a time can be set without a
// native picker module (the app ships over the air). A few wheels side by side make a time. The centre row sits on a `raised`
// band; a tap on a row, a flick, or VoiceOver's increment and decrement change the value, with a selection tick as it lands.
// Text never animates and nothing moves on its own, so Reduce Motion needs no special case.
import { useEffect, useRef } from "react";
import { ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { haptics } from "./haptics";
import { T, Tap } from "./primitives";
import { radius, useTheme } from "./theme";

/** One row's height: also the 44 pt touch target. */
export const WHEEL_ROW = 44;
/** Rows on show: two above the centre, two below. */
const VISIBLE = 5;

export type WheelItem<V extends string | number> = { value: V; label: string };

export function Wheel<V extends string | number>({
  items,
  value,
  onChange,
  label,
  width,
}: {
  items: readonly WheelItem<V>[];
  value: V;
  onChange: (value: V) => void;
  /** What the wheel sets, for screen readers ("Hour"). */
  label: string;
  width?: number;
}) {
  const { colors } = useTheme();
  const ref = useRef<ScrollView>(null);
  const index = Math.max(0, items.findIndex((item) => item.value === value));
  /** The row the finger left the wheel on, so the scroll that follows our own change isn't undone. */
  const landed = useRef(index);
  const place = (to: number, animated: boolean) => ref.current?.scrollTo({ y: to * WHEEL_ROW, animated });
  // A value set from outside (another wheel carried over, the sheet opening) moves this wheel to it.
  useEffect(() => {
    if (landed.current !== index) {
      landed.current = index;
      place(index, false);
    }
  }, [index]);
  const settle = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const to = Math.min(items.length - 1, Math.max(0, Math.round(event.nativeEvent.contentOffset.y / WHEEL_ROW)));
    if (to === landed.current) return;
    landed.current = to;
    haptics.select();
    onChange(items[to]!.value);
  };
  const step = (by: number) => {
    const to = Math.min(items.length - 1, Math.max(0, index + by));
    if (to === index) return;
    landed.current = to;
    place(to, true);
    haptics.select();
    onChange(items[to]!.value);
  };
  const current = items[index];
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: current?.label ?? "" }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) => step(event.nativeEvent.actionName === "increment" ? 1 : -1)}
      style={{ height: WHEEL_ROW * VISIBLE, width: width ?? undefined, flex: width ? undefined : 1 }}
    >
      <View
        pointerEvents="none"
        style={{ position: "absolute", left: 0, right: 0, top: WHEEL_ROW * 2, height: WHEEL_ROW, borderRadius: radius.sm, backgroundColor: colors.raised }}
      />
      <ScrollView
        ref={ref}
        showsVerticalScrollIndicator={false}
        snapToInterval={WHEEL_ROW}
        decelerationRate="fast"
        contentOffset={{ x: 0, y: index * WHEEL_ROW }}
        onMomentumScrollEnd={settle}
        onScrollEndDrag={(event) => {
          // A drag that stops without momentum has already snapped.
          if (Math.abs(event.nativeEvent.velocity?.y ?? 0) < 0.05) settle(event);
        }}
        contentContainerStyle={{ paddingVertical: WHEEL_ROW * 2 }}
      >
        {items.map((item, i) => (
          <Tap
            key={String(item.value)}
            label={item.label}
            feedback="none"
            onPress={() => {
              landed.current = i;
              place(i, true);
              if (i !== index) {
                haptics.select();
                onChange(item.value);
              }
            }}
            style={{ height: WHEEL_ROW, alignItems: "center", justifyContent: "center" }}
          >
            <T variant="body" tone={i === index ? "ink" : "secondary"} style={{ fontVariant: ["tabular-nums"], fontWeight: i === index ? "600" : "400" }} numberOfLines={1}>
              {item.label}
            </T>
          </Tap>
        ))}
      </ScrollView>
    </View>
  );
}
