// Glass-safe entrances and exits for Reanimated layout animations
// (`entering={glassEntering()}`). Never wrap a GlassSurface, GlassPill or
// GlassCircleButton in `FadeIn`: Liquid Glass does not draw near opacity 0, so
// the surface arrives as bare text. These start at 0.4 opacity, rise a few
// points from the anchor (`from`: "below" for bottom chrome such as toasts,
// "above" for top chrome) and settle on a spring with no overshoot. Reduce
// Motion keeps the opacity step and drops the travel.
import { ReduceMotion, withSpring, withTiming } from "react-native-reanimated";
import { DURATION, EASE_OUT } from "../../components/liquid/motion";
import { GLASS_ENTER_FROM, GLASS_EXIT_TO } from "./mode";

export type GlassAnchor = "below" | "above" | "center";

const SETTLE = { duration: 320, dampingRatio: 1, reduceMotion: ReduceMotion.Never };

/** A layout-animation entrance for a glass surface (or a view that holds one). */
export function glassEntering({ from = "center", reduced = false }: { from?: GlassAnchor; reduced?: boolean } = {}) {
  const sign = from === "below" ? 1 : from === "above" ? -1 : 0;
  const rise = reduced ? 0 : sign * GLASS_ENTER_FROM.rise;
  const scale = reduced ? 1 : GLASS_ENTER_FROM.scale;
  return () => {
    "worklet";
    return {
      initialValues: { opacity: GLASS_ENTER_FROM.opacity, transform: [{ translateY: rise }, { scale }] },
      animations: {
        opacity: withTiming(1, { duration: reduced ? DURATION.enter : 140, easing: EASE_OUT, reduceMotion: ReduceMotion.Never }),
        transform: [{ translateY: withSpring(0, SETTLE) }, { scale: withSpring(1, SETTLE) }],
      },
    };
  };
}

/** The matching exit: it leaves the way it came, a little faster. */
export function glassExiting({ from = "center", reduced = false }: { from?: GlassAnchor; reduced?: boolean } = {}) {
  const sign = from === "below" ? 1 : from === "above" ? -1 : 0;
  const rise = reduced ? 0 : sign * GLASS_EXIT_TO.rise;
  const scale = reduced ? 1 : GLASS_EXIT_TO.scale;
  return () => {
    "worklet";
    const timing = { duration: DURATION.exit, easing: EASE_OUT, reduceMotion: ReduceMotion.Never };
    return {
      initialValues: { opacity: 1, transform: [{ translateY: 0 }, { scale: 1 }] },
      animations: {
        opacity: withTiming(GLASS_EXIT_TO.opacity, timing),
        transform: [{ translateY: withTiming(rise, timing) }, { scale: withTiming(scale, timing) }],
      },
    };
  };
}
