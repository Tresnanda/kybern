// ChromeBar: the contract for floating top and bottom chrome on custom screens.
// A bar owns its material, pads the safe area, measures itself and publishes
// its height, so the list underneath insets its content instead of guessing.
// Content scrolls under the material only; interactive chrome always sits on it.
//
// The material is the glass kit's ProgressiveEdge (`ui/glass`): dense only at
// the screen edge (the status bar / home indicator), dissolving across the rest
// of the bar like iOS 26's scroll edge effect. A top bar's material stays clear
// at rest and fills over the first 8 pt of scroll, on the UI thread. For the
// Synara-style header with glass circles and a title pill use FloatingHeader.
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react";
import {
  Dimensions,
  Platform,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ProgressiveEdge } from "./glass/ProgressiveEdge";
export { useReduceTransparency } from "./glass/useGlass";

/** The least a bottom bar's ramp runs, when the bar itself is short. */
export const EDGE_FADE = 48;
/** How far below a top bar its material keeps dissolving. */
export const TOP_FADE = 20;
/**
 * Leading space the iPadOS window controls (● ● ●) take in a custom header.
 * Native stack headers handle this themselves. Until a native module can read
 * the corner-adaptive margins, a windowed iPad (window narrower than the
 * screen) reserves 78 pt (ux-thread H11).
 */
export function useWindowControlsInset() {
  const { width } = useWindowDimensions();
  if (Platform.OS !== "ios" || !Platform.isPad) return 0;
  return width < Dimensions.get("screen").width - 1 ? 78 : 0;
}

type Heights = { top: number; bottom: number };
const ChromeContext = createContext<{
  heights: Heights;
  publish: (edge: keyof Heights, height: number) => void;
}>({ heights: { top: 0, bottom: 0 }, publish: () => {} });

/** Wrap a screen that uses ChromeBars; lists read the heights with `useChromeInsets`. */
export function ChromeProvider({ children }: PropsWithChildren) {
  const [heights, setHeights] = useState<Heights>({ top: 0, bottom: 0 });
  const publish = useCallback((edge: keyof Heights, height: number) => {
    const rounded = Math.round(height);
    setHeights((old) => (old[edge] === rounded ? old : { ...old, [edge]: rounded }));
  }, []);
  const value = useMemo(() => ({ heights, publish }), [heights, publish]);
  return <ChromeContext.Provider value={value}>{children}</ChromeContext.Provider>;
}

/**
 * The measured bar heights (safe areas included). Use them as the list's
 * content inset; when a bar grows (a status strip appears), adjust the list by
 * the delta in the same frame rather than animating the list.
 */
export function useChromeInsets() {
  return useContext(ChromeContext).heights;
}

/** For chrome that measures itself (FloatingHeader): report a bar's height. */
export function useChromePublish() {
  return useContext(ChromeContext).publish;
}

export function ChromeBar({
  edge,
  scrollY,
  tone = "background",
  avoidWindowControls = true,
  safeArea = true,
  style,
  children,
}: PropsWithChildren<{
  edge: "top" | "bottom";
  /** The list's scroll offset: the top bar reveals its material over the first 8 pt. */
  scrollY?: SharedValue<number>;
  /** The page colour the material dissolves into (`grouped` on settings-style pages). */
  tone?: "background" | "grouped";
  /** Top bars on iPad keep clear of the window controls. */
  avoidWindowControls?: boolean;
  /** Pad the screen's safe area (off for bars inside a smaller frame). */
  safeArea?: boolean;
  style?: StyleProp<ViewStyle>;
}>) {
  const insets = useSafeAreaInsets();
  const windowControls = useWindowControlsInset();
  const { publish } = useContext(ChromeContext);
  const [height, setHeight] = useState(0);
  const top = edge === "top";
  const edgeInset = safeArea ? (top ? insets.top : insets.bottom) : 0;
  return (
    <View
      pointerEvents="box-none"
      onLayout={(e) => {
        setHeight(Math.round(e.nativeEvent.layout.height));
        publish(edge, e.nativeEvent.layout.height);
      }}
      style={[
        {
          position: "absolute",
          start: 0,
          end: 0,
          [edge]: 0,
          paddingTop: top && safeArea ? insets.top : 0,
          paddingBottom: !top && safeArea ? insets.bottom : 0,
          paddingStart: top && avoidWindowControls ? windowControls : 0,
        },
        style,
      ]}
    >
      {height > 0 && (
        <ProgressiveEdge
          edge={edge}
          // A top bar keeps dissolving TOP_FADE below itself; a short bottom bar still ramps EDGE_FADE.
          height={top ? height + TOP_FADE : Math.max(height, EDGE_FADE + edgeInset)}
          solid={edgeInset}
          scrollY={top ? scrollY : undefined}
          tone={tone}
          style={top ? { top: 0 } : { bottom: 0 }}
        />
      )}
      {children}
    </View>
  );
}
