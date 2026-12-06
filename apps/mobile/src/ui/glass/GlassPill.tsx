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
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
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
  const flat = (StyleSheet.flatten(style) ?? {}) as ViewStyle;
  // Where the pill sits in its parent's row; the rest lays out its content.
  const outer: ViewStyle = {
    height,
    borderRadius: height / 2,
    flex: flat.flex,
    flexShrink: flat.flexShrink ?? 1,
    maxWidth: flat.maxWidth,
    alignSelf: flat.alignSelf,
    minWidth: 0,
  };
  const row: ViewStyle = {
    height,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: height >= 40 ? 16 : 12,
    gap: 7,
    minWidth: 0,
    ...flat,
    flex: undefined,
    maxWidth: undefined,
    alignSelf: undefined,
    flexShrink: 1,
    borderRadius: height / 2,
  };
  const slop = height < 44 ? { top: (44 - height) / 2, bottom: (44 - height) / 2 } : undefined;
  const glassy = variant === "glass";
  // Liquid Glass: the glass is the outermost view, so a GlassGroup can merge it
  // with its neighbours, and it answers the finger itself (no scale).
  if (glassy && glass.mode === "liquid")
    return (
      <GlassSurface ref={ref} interactive={!!onPress && !disabled} style={outer}>
        {onPress ? (
          <Tap label={label ?? "Open"} hint={hint} onPress={onPress} disabled={disabled} feedback="none" dimWhenDisabled={false} hitSlop={slop} style={row}>
            {children}
          </Tap>
        ) : (
          <View style={row}>{children}</View>
        )}
      </GlassSurface>
    );
  const body = glassy ? (
    <GlassSurface ref={ref} lift="small" style={[outer, row, { flexShrink: 1 }]}>
      {children}
    </GlassSurface>
  ) : (
    <View ref={ref} collapsable={false} style={[outer, row, { backgroundColor: glass.tokens.well }]}>
      {children}
    </View>
  );
  if (!onPress) return body;
  return (
    <Tap
      label={label ?? "Open"}
      hint={hint}
      onPress={onPress}
      disabled={disabled}
      dimWhenDisabled={!glassy}
      hitSlop={slop}
      style={{
        minHeight: height,
        justifyContent: "center",
        flexShrink: outer.flexShrink,
        flex: outer.flex,
        maxWidth: outer.maxWidth,
        alignSelf: outer.alignSelf,
        minWidth: 0,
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
