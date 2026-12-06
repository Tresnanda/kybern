// GlassSurface: the one material for floating chrome (header circles, the title
// pill, workspace pills, the composer card, toasts). Screens never style glass
// themselves; they place a GlassSurface and put content on it.
//
//   iOS 26+        native Liquid Glass (`GlassView`, regular). `interactive`
//                  gives buttons the system's touch response.
//   older iOS      system chrome blur + `tint`, soft shadow, no hairline.
//   Android, and   opaque `surface` with a soft shadow (elevation look). Reduce
//   Reduce Trans-  Transparency / Increase Contrast add a 1 pt `line` edge.
//   parency
//
// One blur per floating surface: never put a GlassSurface on another one. A
// control inside a glass card uses the `well` fill (`useGlass().tokens.well`).
// Don't animate a GlassSurface's (or its parent's) opacity toward 0 on iOS 26:
// the glass stops rendering below ~0.1. Move or scale it instead.
//
// `GlassGroup` wraps sibling surfaces so Liquid Glass merges them when they
// come within `spacing` (a pill sliding in next to another flows into it);
// elsewhere it is a plain View. `GlassFill` is the bare material for shapes
// drawn through a mask (menus, edges), where a GlassView cannot be clipped.
import { BlurView } from "expo-blur";
import { GlassContainer, GlassView } from "expo-glass-effect";
import type { PropsWithChildren, Ref } from "react";
import { StyleSheet, View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import { radius as radii, useTheme } from "../theme";
import { useGlass } from "./useGlass";

export type GlassLift = "regular" | "small" | "none";

export function GlassSurface({
  radius = radii.full,
  interactive = false,
  lift = "regular",
  clip = false,
  style,
  children,
  ref,
  ...view
}: PropsWithChildren<
  Omit<ViewProps, "style"> & {
    /** Corner radius; pills and circles keep the default (full). */
    radius?: number;
    /** iOS 26: the glass answers touches itself (buttons). */
    interactive?: boolean;
    /** Shadow under the fallbacks; Liquid Glass draws its own. */
    lift?: GlassLift;
    /** Clip content to the shape (a card with scrolling content). */
    clip?: boolean;
    style?: StyleProp<ViewStyle>;
    ref?: Ref<View>;
  }
>) {
  const glass = useGlass();
  const { colors } = useTheme();
  const shape: ViewStyle = { borderRadius: radius, ...(clip ? { overflow: "hidden" } : null) };
  // Liquid Glass draws its own edge and light; clipping the GlassView
  // (`overflow: hidden`) cuts that rim into a second, harder outline. Its
  // content is clipped by an inner view instead.
  if (glass.mode === "liquid") {
    const pad = Number((StyleSheet.flatten(style) ?? {}).padding ?? 0);
    return (
      <GlassView
        ref={ref}
        glassEffectStyle="regular"
        isInteractive={interactive}
        colorScheme={glass.dark ? "dark" : "light"}
        style={[{ borderRadius: radius }, style]}
        {...view}
      >
        {clip ? <View style={{ borderRadius: Math.max(0, radius - pad), overflow: "hidden" }}>{children}</View> : children}
      </GlassView>
    );
  }
  const shadow =
    lift === "none" ? undefined : lift === "small" ? glass.tokens.shadowSmall : glass.tokens.shadow;
  return (
    <View
      ref={ref}
      style={[
        shape,
        {
          boxShadow: shadow,
          backgroundColor: glass.mode === "solid" ? colors.surface : undefined,
        },
        glass.edge ? { borderWidth: 1, borderColor: colors.line } : null,
        style,
      ]}
      {...view}
    >
      {glass.mode === "blur" && (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: "hidden" }]}>
          <GlassFill />
        </View>
      )}
      {children}
    </View>
  );
}

/** Sibling glass surfaces that merge and split as they move (Liquid Glass only). */
export function GlassGroup({
  spacing = 10,
  style,
  children,
}: PropsWithChildren<{ spacing?: number; style?: StyleProp<ViewStyle> }>) {
  const glass = useGlass();
  if (glass.mode === "liquid")
    return (
      <GlassContainer spacing={spacing} style={style}>
        {children}
      </GlassContainer>
    );
  return <View style={style}>{children}</View>;
}

/**
 * The bare material, filling its parent: a chrome blur with the kit's tint on
 * iOS (opaque `surface` under Reduce Transparency / Increase Contrast and on
 * Android). For shapes drawn through a mask, such as a morphing menu.
 */
export function GlassFill({ intensity = 80 }: { intensity?: number }) {
  const glass = useGlass();
  const { colors } = useTheme();
  if (glass.mode === "solid")
    return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.surface }]} />;
  return (
    <>
      <BlurView
        pointerEvents="none"
        intensity={intensity}
        tint={glass.dark ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
        style={StyleSheet.absoluteFill}
      />
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: glass.tokens.tint }]} />
    </>
  );
}
