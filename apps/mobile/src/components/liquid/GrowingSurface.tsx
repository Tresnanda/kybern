// The composer card that turns into a panel and back: one floating surface whose size changes while what is on it cross-fades.
// The card's own content stays mounted under the panel, so a draft, its caret and its attachments are there when it returns.
//
//   surface   one childless GlassSurface behind everything, standing on the bottom edge. Only its height animates, so no text
//             reflows and Liquid Glass stays one layer that never fades.
//   layers    the card, the panel, and the panel that is leaving. Each hangs from the surface's top edge and is cut at the
//             bottom, so its title rides with that edge and the rest is uncovered, or covered, under it.
//
// The box in the layout takes its new height at once: a footer measured around it moves the page once and not on every frame.
// A new panel, an answer or a finger retargets the spring from where the surface is. It is critically damped: a tap carries no
// energy to bounce with. Reduce Motion: the surface has its new size at once and fades in with its content.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import Animated, { ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { GlassSurface } from "../../ui/glass/GlassSurface";
import { DURATION, EASE_OUT, ENERGY_PT_S, FADE, project, rubberBand } from "./motion";

/** The surface changing size. Softer than a selection: it is the largest thing that moves on the page. */
const GROW = { duration: 380, dampingRatio: 1, reduceMotion: ReduceMotion.System };
/** Liquid Glass draws nothing near zero. */
const GLASS_LOW = 0.4;
/** What arrives this soon after the page is up belongs to its opening: it is there, and does not grow while the page still slides in. */
const OPENING_MS = 1000;
/** The part of its height a panel has to be pulled down, or thrown, to fold. */
const FOLD_AT = 0.3;

export interface Panel {
  /** A new key grows into a new panel; the same key keeps its state. */
  key: string;
  node: ReactNode;
}

type Pull = ReturnType<typeof Gesture.Pan>;
interface Growth {
  /** Call it in the same event that changes the panel's own height, so the surface grows to it. */
  grow: () => void;
  /** Pull the panel down: one for its grabber and one for its title, because a gesture has one place. */
  drag: { grabber: Pull; title: Pull } | null;
}
const GrowthContext = createContext<Growth>({ grow: () => {}, drag: null });
/** For what is on a panel. Outside one it does nothing. */
export const useGrowth = () => useContext(GrowthContext);

const REST = "";

function Layer({
  shown,
  settled,
  surface,
  height,
  from,
  radius,
  style,
  children,
  onHeight,
}: {
  shown: boolean;
  /** Nothing moves: it is there, or gone, at once. */
  settled: boolean;
  /** The surface's height now. */
  surface: SharedValue<number>;
  /** This layer's own height. */
  height: SharedValue<number>;
  /** Its opacity when it is mounted. */
  from: number;
  radius: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  onHeight: (height: number) => void;
}) {
  const opacity = useSharedValue(from);
  const reduced = useReducedMotion();
  const box = useRef<View>(null);
  // Its size is known as it is mounted: `onLayout` waits for a free moment, and a page that opens has few.
  useLayoutEffect(() => {
    const height = box.current?.getBoundingClientRect().height;
    if (height) onHeight(height);
    // Once; `onLayout` tells what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    // The old words are gone before the new ones are strong, so they are never read over each other.
    // Under Reduce Motion the surface has left what goes, so its words don't stay behind to fade.
    if (settled || (reduced && !shown)) opacity.set(shown ? 1 : 0);
    else opacity.set(withTiming(shown ? 1 : 0, { duration: shown ? DURATION.enter + 40 : DURATION.exit - 30, easing: EASE_OUT, reduceMotion: ReduceMotion.Never }));
    // Only what is shown starts a fade; coming to rest does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, opacity]);
  const motion = useAnimatedStyle(() => ({
    opacity: opacity.get(),
    transform: [{ translateY: height.get() ? height.get() - surface.get() : 0 }],
  }));
  return (
    <View
      ref={box}
      pointerEvents={shown ? "box-none" : "none"}
      accessibilityElementsHidden={!shown}
      importantForAccessibility={shown ? "auto" : "no-hide-descendants"}
      onLayout={(event) => onHeight(event.nativeEvent.layout.height)}
      style={shown ? null : styles.away}
    >
      {/* Cut at the surface's bottom only: a layer that is lower than the surface hangs above its own place until both agree. */}
      <View pointerEvents="box-none" style={[styles.cut, { borderRadius: radius }]}>
        <Animated.View style={[style, motion]}>{children}</Animated.View>
      </View>
    </View>
  );
}

function PanelLayer(props: Omit<Parameters<typeof Layer>[0], "height">) {
  const height = useSharedValue(0);
  const { onHeight } = props;
  return (
    <Layer
      {...props}
      height={height}
      onHeight={(next) => {
        onHeight(next);
        height.set(next);
      }}
    />
  );
}

export function GrowingSurface({
  panel,
  onFold,
  radius,
  panelRadius,
  style,
  children,
}: {
  /** What the card has grown into; null is the card itself. */
  panel?: Panel | null;
  /** Pulled down far enough, or thrown. Without it the panel stays put. */
  onFold?: () => void;
  radius: number;
  panelRadius: number;
  /** The card's own padding. */
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const key = panel?.key ?? REST;
  // While nothing moves the surface is exactly as high as its content, laid out with it and not a frame later.
  const [still, setStill] = useState<string | null>(key);
  const [before, setBefore] = useState(key);
  const [leaving, setLeaving] = useState<readonly Panel[]>([]);
  const opened = useRef(0);
  // From when the page is up, not from when it began: a busy phone takes its time in between.
  useEffect(() => {
    opened.current = Date.now();
  }, []);
  const latest = useRef<Panel | null>(null);
  if (before !== key) {
    const gone = latest.current;
    setBefore(key);
    if (still === before && (!opened.current || Date.now() - opened.current < OPENING_MS)) setStill(key);
    else {
      setLeaving([...leaving.filter((other) => other.key !== key && other.key !== before), ...(gone && gone.key === before ? [gone] : [])]);
      setStill(null);
    }
  }
  const settled = still === key;

  const surface = useSharedValue(0);
  const card = useSharedValue(0);
  const light = useSharedValue(1);
  const heights = useRef(new Map<string, number>()).current;
  const shown = useRef(key);
  const quiet = useRef(settled);

  const rest = useCallback((at: string) => {
    if (shown.current !== at) return;
    setStill(at);
    setLeaving([]);
  }, []);
  const go = useCallback(() => {
    const at = shown.current;
    const to = heights.get(at);
    if (to === undefined) return;
    surface.set(
      withSpring(to, GROW, (finished) => {
        "worklet";
        if (finished) scheduleOnRN(rest, at);
      }),
    );
  }, [heights, rest, surface]);
  const measured = useCallback(
    (at: string, height: number) => {
      const known = heights.get(at);
      heights.set(at, height);
      if (at !== shown.current || known === height) return;
      if (quiet.current) surface.set(height);
      else go();
    },
    [go, heights, surface],
  );
  useLayoutEffect(() => {
    latest.current = panel ?? null;
  });
  useLayoutEffect(() => {
    quiet.current = settled;
  }, [settled]);
  useLayoutEffect(() => {
    if (shown.current === key) return;
    shown.current = key;
    quiet.current = settled;
    if (settled) {
      const height = heights.get(key);
      if (height !== undefined) surface.set(height);
      return;
    }
    if (reduced) {
      light.set(GLASS_LOW);
      light.set(withTiming(1, FADE));
    }
    go();
  }, [key, go, light, reduced, settled, heights, surface]);
  // A panel that left is measured again if it returns.
  useLayoutEffect(() => {
    if (settled) for (const at of heights.keys()) if (at !== key && at !== REST) heights.delete(at);
  }, [settled, key, heights]);

  const grow = useCallback(() => setStill(null), []);
  const fold = useRef(onFold);
  fold.current = onFold;
  const folded = useCallback(() => fold.current?.(), []);
  const foldable = !!panel && !!onFold;
  const top = useSharedValue(0);
  const growth = useMemo<Growth>(
    () => {
      const pull = () =>
        Gesture.Pan()
            .activeOffsetY([-10, 10])
            .failOffsetX([-24, 24])
            .onStart(() => {
              top.set(surface.get());
              scheduleOnRN(grow);
            })
            .onUpdate(({ translationY }) => {
              const pulled = top.get() - translationY;
              const low = card.get();
              surface.set(pulled > top.get() ? top.get() + rubberBand(pulled - top.get(), 160) : Math.max(low, pulled));
            })
            .onEnd(({ translationY, velocityY }) => {
              const away = top.get() - card.get();
              const folds = away > 0 && project(translationY, velocityY, 0.99) > away * FOLD_AT;
              const energy = Math.abs(velocityY) > ENERGY_PT_S ? -velocityY : 0;
              surface.set(
                withSpring(folds ? card.get() : top.get(), { ...GROW, velocity: energy }, (finished) => {
                  "worklet";
                  if (finished && !folds) scheduleOnRN(rest, key);
                }),
              );
              if (folds) scheduleOnRN(folded);
            });
      return { grow, drag: foldable ? { grabber: pull(), title: pull() } : null };
    },
    // `key`: the gesture belongs to one panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [grow, foldable, key, surface, card, top, rest, folded],
  );

  const backdrop = useAnimatedStyle(() => ({ height: surface.get(), opacity: light.get() }));
  const panels = panel ? [...leaving, panel] : leaving;
  const corner = panel ? panelRadius : radius;
  return (
    <View>
      <Animated.View pointerEvents="none" style={[styles.backdrop, settled ? styles.still : null, backdrop]}>
        <GlassSurface radius={corner} style={StyleSheet.absoluteFill} />
      </Animated.View>
      <Layer
        shown={!panel}
        settled={settled}
        surface={surface}
        height={card}
        from={panel ? 0 : 1}
        radius={radius}
        style={style}
        onHeight={(height) => {
          measured(REST, height);
          card.set(height);
        }}
      >
        {children}
      </Layer>
      {panels.map((each) => (
        <PanelLayer key={each.key} shown={each === panel} settled={settled} surface={surface} from={settled ? 1 : 0} radius={panelRadius} onHeight={(height) => measured(each.key, height)}>
          {/* A panel that leaves has nothing left to grow. */}
          <GrowthContext value={growth}>{each.node}</GrowthContext>
        </PanelLayer>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: { position: "absolute", left: 0, right: 0, bottom: 0 },
  still: { minHeight: "100%", maxHeight: "100%" },
  cut: { overflow: "hidden", marginTop: -2000, paddingTop: 2000 },
  away: { position: "absolute", left: 0, right: 0, bottom: 0 },
});
