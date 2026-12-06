// GlassPill: a capsule holding a short row (icon + text). Variants:
//   glass   floating chrome: the thread's title pill, the workspace pills,
//           the "Done" pill on sheets. A GlassSurface.
//   well    a chip inside a glass card (the composer's model pill): the
//           `well` fill, no second glass layer.
// With `onPress` it is a button (label required; 44 pt target even when the
// pill is shorter); without, a static capsule. Content truncates rather than
// pushing the pill past its row: give text `numberOfLines={1}` and
// `flexShrink: 1`.
import type { PropsWithChildren, Ref } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { T, Tap } from "../primitives";
import { GlassSurface } from "./GlassSurface";
import { useGlass } from "./useGlass";

export function GlassPill({
  label,
  hint,
  onPress,
  disabled,
  variant = "glass",
  height = 44,
  style,
  children,
  ref,
}: PropsWithChildren<{
  /** Accessible name; required when the pill is a button. */
  label?: string;
  hint?: string;
  onPress?: () => void;
  disabled?: boolean;
  variant?: "glass" | "well";
  /** Visual height; the target stays 44. */
  height?: number;
  /** Layout of the capsule's row (padding, gap, max width, flex). */
  style?: StyleProp<ViewStyle>;
  ref?: Ref<View>;
}>) {
  const glass = useGlass();
  const row: StyleProp<ViewStyle> = [
    {
      height,
      borderRadius: height / 2,
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: height >= 40 ? 16 : 12,
      gap: 7,
      minWidth: 0,
    },
    style,
  ];
  const liquid = variant === "glass" && glass.mode === "liquid";
  const body =
    variant === "glass" ? (
      <GlassSurface ref={ref} interactive={!!onPress && !disabled} lift="small" style={row}>
        {children}
      </GlassSurface>
    ) : (
      <View ref={ref} collapsable={false} style={[row, { backgroundColor: glass.tokens.well }]}>
        {children}
      </View>
    );
  if (!onPress) return body;
  const flat = (Array.isArray(style) ? Object.assign({}, ...style) : style) as ViewStyle | undefined;
  return (
    <Tap
      label={label ?? "Open"}
      hint={hint}
      onPress={onPress}
      disabled={disabled}
      feedback={liquid ? "none" : "scale"}
      dimWhenDisabled={variant !== "glass"}
      hitSlop={height < 44 ? { top: (44 - height) / 2, bottom: (44 - height) / 2 } : undefined}
      style={{
        minHeight: height,
        justifyContent: "center",
        flexShrink: flat?.flexShrink ?? 1,
        flex: flat?.flex,
        minWidth: 0,
        maxWidth: flat?.maxWidth,
      }}
    >
      {body}
    </Tap>
  );
}

/**
 * The glass "Done" pill a sheet closes with (its label names what closes). In a
 * native iOS 26 header the system already puts bar items on shared glass, so
 * there it draws only its text; elsewhere it brings its own pill.
 */
export function DonePill({ label, onPress, title = "Done" }: { label: string; onPress: () => void; title?: string }) {
  const glass = useGlass();
  if (glass.mode === "liquid")
    return (
      <Tap label={label} onPress={onPress} style={{ minHeight: 44, paddingHorizontal: 12, justifyContent: "center" }}>
        <T variant="label" numberOfLines={1}>
          {title}
        </T>
      </Tap>
    );
  return (
    <GlassPill label={label} onPress={onPress} height={36} style={{ paddingHorizontal: 14 }}>
      <T variant="label" numberOfLines={1}>
        {title}
      </T>
    </GlassPill>
  );
}
