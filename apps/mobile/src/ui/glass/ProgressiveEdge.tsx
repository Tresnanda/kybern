// ProgressiveEdge: where scrolling content meets floating chrome. Like iOS 26's
// scroll edge effect, it is densest at the screen edge and dissolves toward the
// content, so text fades and softens under the chrome instead of hitting a bar,
// and nothing legible shows through the gaps between floating pills.
//
//   iOS      the progressive blur (`components/ui/progressive-blur.tsx`, three
//            masked layers) plus a fade into the page colour: `solid` points at
//            the edge are nearly opaque, then an eased ramp to clear.
//   Android  the same fade without blur (no real-time blur that costs frames).
//   Reduce   the fade only, opaque over `solid`.
//   Transparency / Increase Contrast
//
// Place it absolutely at its edge, after the content it covers, under the
// chrome. `scrollY` (top edges) keeps it clear at rest and reveals it over the
// first `reveal` points of scroll, on the UI thread. Never interactive.
import { LinearGradient } from "expo-linear-gradient";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { interpolate, useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { ProgressiveBlur } from "../../components/ui/progressive-blur";
import { useTheme, type Colors } from "../theme";
import { useGlass } from "./useGlass";

// Fade alpha from the edge inward. Glass: the blur carries most of the work, so
// the colour only veils it. Solid: the colour alone has to hide the content.
const GLASS_FADE = { alpha: ["E0", "B8", "00"] } as const;
const SOLID_FADE = { alpha: ["FF", "FF", "B3", "4D", "14", "00"], stops: [0.3, 0.6, 0.85] } as const;

export function ProgressiveEdge({
  edge,
  height,
  solid = 0,
  scrollY,
  reveal = 8,
  tone = "background",
  style,
}: {
  edge: "top" | "bottom";
  /** Total height, from the screen edge inward. */
  height: number;
  /** Points at the screen edge that stay (nearly) opaque: the status bar or home indicator. */
  solid?: number;
  /** Scroll offset: a top edge stays clear at rest and fills as content passes under. */
  scrollY?: SharedValue<number>;
  reveal?: number;
  /** The page colour the content fades into. */
  tone?: keyof Pick<Colors, "background" | "grouped" | "surface">;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors } = useTheme();
  const glass = useGlass();
  const top = edge === "top";
  const total = Math.max(1, height);
  const hold = Math.min(Math.max(0, solid), total - 1);
  const shown = useAnimatedStyle(() => ({
    opacity: scrollY ? interpolate(scrollY.get(), [0, reveal], [0, 1], "clamp") : 1,
  }));
  const color = colors[tone].slice(0, 7);
  const h = hold / total;
  // Locations run from the screen edge inward; the gradient's direction flips per edge.
  const blurred = glass.mode !== "solid";
  const fade = blurred
    ? {
        colors: GLASS_FADE.alpha.map((a) => `${color}${a}`),
        locations: [0, h, 1],
      }
    : {
        colors: SOLID_FADE.alpha.map((a) => `${color}${a}`),
        locations: [0, h, ...SOLID_FADE.stops.map((s) => h + (1 - h) * s), 1],
      };
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        { position: "absolute", left: 0, right: 0, height: total, [edge]: 0 },
        shown,
        style,
      ]}
    >
      {blurred && (
        <ProgressiveBlur
          edge={edge}
          height={total}
          fadeStart={hold}
          layers={3}
          intensity={60}
          tint={glass.dark ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
          style={{ [edge]: 0 }}
        />
      )}
      <View style={StyleSheet.absoluteFill}>
        <LinearGradient
          colors={fade.colors as unknown as [string, string, ...string[]]}
          locations={fade.locations as unknown as [number, number, ...number[]]}
          start={{ x: 0, y: top ? 0 : 1 }}
          end={{ x: 0, y: top ? 1 : 0 }}
          style={StyleSheet.absoluteFill}
        />
      </View>
    </Animated.View>
  );
}
