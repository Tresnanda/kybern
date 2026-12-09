// Stepper: − and + for a small whole number ("Every 4 hours"), as the trailing control of a `ListRow`. Two 32 pt `raised`
// circles 8 pt apart, 44 pt targets, a selection haptic per step, and an adjustable value for screen readers. The number
// itself is the row's title, so it never shifts the buttons.
import { View } from "react-native";
import { haptics } from "./haptics";
import { Icon, Tap } from "./primitives";
import { radius, useTheme } from "./theme";

const SIZE = 32;

export function Stepper({ value, min, max, onChange, label, disabled }: { value: number; min: number; max: number; onChange: (value: number) => void; label: string; disabled?: boolean }) {
  const { colors } = useTheme();
  const step = (by: number) => {
    const next = Math.min(max, Math.max(min, value + by));
    if (next === value) return;
    haptics.select();
    onChange(next);
  };
  const button = (by: number) => (
    <Tap
      label={by < 0 ? `Fewer: ${label}` : `More: ${label}`}
      disabled={disabled || (by < 0 ? value <= min : value >= max)}
      onPress={() => step(by)}
      hitSlop={6}
      style={{ width: SIZE, height: SIZE, minWidth: SIZE, minHeight: SIZE, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: colors.raised }}
    >
      <Icon name={by < 0 ? "minus" : "plus"} size={15} color={colors.ink} />
    </Tap>
  );
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min, max, now: value }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) => step(event.nativeEvent.actionName === "increment" ? 1 : -1)}
      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      {button(-1)}
      {button(1)}
    </View>
  );
}
