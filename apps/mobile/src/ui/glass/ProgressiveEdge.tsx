// ProgressiveEdge: where scrolling content meets floating chrome. Like iOS 26's
// scroll edge effect (and Synara), it is solid page colour at the screen edge
// and dissolves toward the content, so text fades and softens under the chrome
// instead of hitting a bar, and nothing legible shows through the gaps between
// floating pills.
//
//   ┌ screen edge ─────────────┐
//   │ solid: page colour, 100 % │  `solid` points (status bar, or the whole
//   │                           │  composer + pill band at the bottom)
//   ├ eased ramp to clear ──────┤  the rest of `height`; iOS adds a
//   └ content ──────────────────┘  progressive blur under the ramp
//
//   iOS      progressive blur (`components/ui/progressive-blur.tsx`) + the fade.
//   Android  the fade without blur (no real-time blur that costs frames).
//   Reduce Transparency / Increase Contrast: the fade only.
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

// The ramp after the solid band, from the band's end to clear: an ease-out
// curve (fast at first, a long soft tail) so there is no visible line where
// the band ends. Stops are fractions of the ramp.
const RAMP = { alpha: ["FF", "FF", "D9", "8C", "40", "14", "00"], stops: [0.2, 0.45, 0.7, 0.88] } as const;

/**
 * How far an Android sheet's content runs up under its header (grabber + Done
 * pill), dissolving there when scrolled. `SheetTitle` starts this much lower,
 * so at rest the title sits where it always did, clear of the edge.
 */
export const SHEET_EDGE = 16;

export function ProgressiveEdge({
  edge,
  height,
  solid = 0,
  scrollY,
  reveal = 8,
  tone = "background",
  color: colorOverride,
  blur = true,
  style,
}: {
  edge: "top" | "bottom";
  /** Total height, from the screen edge inward. */
  height: number;
  /** Points at the screen edge that are fully opaque: the status bar, or the composer and its pills. */
  solid?: number;
  /** Scroll offset: a top edge stays clear at rest and fills as content passes under. */
  scrollY?: SharedValue<number>;
  reveal?: number;
  /** The page colour the content fades into. */
  tone?: keyof Pick<Colors, "background" | "grouped" | "surface">;
  /** A surface colour outside the tones (an Android sheet drawn in its page's colour). `#RRGGBB`. */
  color?: string;
  /** Off behind a glass card (the composer): the card is the one glass layer there, the edge only fades. */
  blur?: boolean;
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
  const color = (colorOverride ?? colors[tone]).slice(0, 7);
  const h = hold / total;
  // Locations run from the screen edge inward; the gradient's direction flips per edge.
  const blurred = blur && glass.mode !== "solid";
  const fade = {
    colors: RAMP.alpha.map((a) => `${color}${a}`),
    locations: [0, h, ...RAMP.stops.map((stop) => h + (1 - h) * stop), 1],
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
