// GlassCircleButton: an icon-only circle with a 44 pt target and a required
// label. Variants:
//   glass       floating chrome (back, "…", Home's header): a GlassSurface.
//   well        a control inside a glass card (the composer's "+").
//   prominent   the commit (Send): `prominent` fill; when disabled it turns
//               into a quiet well with a muted glyph instead of fading.
//   negative    Stop while an agent runs: a red circle.
// A visual smaller than 44 keeps a 44 pt target through `hitSlop`.
//
// Press feedback: Liquid Glass answers the finger natively (`interactive`);
// every other variant and fallback scales to 0.96 in 120 ms (Tap).
import type { Ref } from "react";
import { View } from "react-native";
import { Icon, Tap, type IconName } from "../primitives";
import { useTheme } from "../theme";
import { GlassSurface } from "./GlassSurface";
import { useGlass } from "./useGlass";

export type GlassCircleVariant = "glass" | "well" | "prominent" | "negative";

export function GlassCircleButton({
  name,
  label,
  onPress,
  disabled,
  variant = "glass",
  size = 44,
  iconSize,
  color,
  selected,
  expanded,
  ref,
}: {
  name: IconName;
  /** Accessible name; every icon-only control has one. */
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: GlassCircleVariant;
  /** Visual diameter (the target stays at least 44). */
  size?: number;
  iconSize?: number;
  color?: string;
  selected?: boolean;
  expanded?: boolean;
  /** The circle itself, for menus that grow out of it. */
  ref?: Ref<View>;
}) {
  const { colors } = useTheme();
  const glass = useGlass();
  const slop = Math.max(0, (44 - size) / 2);
  const glyph = iconSize ?? (size >= 44 ? 20 : Math.round(size * 0.5));
  const quiet = variant === "prominent" && disabled;
  const fill =
    variant === "prominent"
      ? quiet
        ? glass.tokens.well
        : colors.prominent
      : variant === "negative"
        ? colors.negative
        : variant === "well"
          ? glass.tokens.well
          : undefined;
  const ink =
    color ??
    (quiet
      ? colors.muted
      : variant === "prominent"
        ? colors.onProminent
        : variant === "negative"
          ? "#FFFFFF"
          : colors.ink);
  const circle = { width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" } as const;
  const liquid = variant === "glass" && glass.mode === "liquid";
  // Liquid Glass: the glass is outermost (a GlassGroup can merge it) and
  // answers the finger itself, so the Tap inside adds no scale.
  if (liquid)
    return (
      <GlassSurface ref={ref} interactive={!disabled} style={circle}>
        <Tap
          label={label}
          onPress={onPress}
          disabled={disabled}
          selected={selected}
          expanded={expanded}
          hitSlop={slop || undefined}
          feedback="none"
          dimWhenDisabled={false}
          style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
        >
          <View style={{ opacity: disabled ? 0.38 : 1 }}>
            <Icon name={name} size={glyph} color={ink} />
          </View>
        </Tap>
      </GlassSurface>
    );
  return (
    <Tap
      label={label}
      onPress={onPress}
      disabled={disabled}
      selected={selected}
      expanded={expanded}
      hitSlop={slop || undefined}
      dimWhenDisabled={variant !== "glass" && !quiet}
      style={{ minWidth: size, minHeight: size, alignItems: "center", justifyContent: "center" }}
    >
      {variant === "glass" ? (
        <GlassSurface ref={ref} lift="small" style={circle}>
          <View style={{ opacity: disabled ? 0.38 : 1 }}>
            <Icon name={name} size={glyph} color={ink} />
          </View>
        </GlassSurface>
      ) : (
        <View ref={ref} collapsable={false} style={[circle, { backgroundColor: fill }]}>
          <Icon name={name} size={glyph} color={ink} />
        </View>
      )}
    </Tap>
  );
}

/**
 * Several icon buttons on one glass capsule (Home's Tasks · Notes · Settings,
 * the thread's trailing actions): one surface, 44 pt targets, no gaps.
 */
export function GlassButtonGroup({
  items,
}: {
  items: readonly { name: IconName; label: string; onPress: () => void; disabled?: boolean }[];
}) {
  const { colors } = useTheme();
  return (
    <GlassSurface lift="small" style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 2 }}>
      {items.map((item) => (
        <Tap
          key={item.label}
          label={item.label}
          onPress={item.onPress}
          disabled={item.disabled}
          dimWhenDisabled={false}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <View style={{ opacity: item.disabled ? 0.38 : 1 }}>
            <Icon name={item.name} size={20} color={colors.ink} />
          </View>
        </Tap>
      ))}
    </GlassSurface>
  );
}
