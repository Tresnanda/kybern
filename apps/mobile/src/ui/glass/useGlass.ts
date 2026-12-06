// The reader's material settings, read once for the whole app and kept current
// (one listener per setting, shared by every surface). `useGlass()` is what
// every kit surface asks: which mode to draw (`mode.ts`) and whether a solid
// surface needs its defined edge.
import { isGlassEffectAPIAvailable, isLiquidGlassAvailable } from "expo-glass-effect";
import { useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { useTheme } from "../theme";
import { glassNeedsEdge, glassTokens, resolveGlassMode, type GlassMode } from "./mode";

// Expo Go and dev builds both ship the module; a build without it (or an iOS 26
// beta without the API) falls back to the blur instead of crashing.
let liquid: boolean | undefined;
function liquidAvailable() {
  if (liquid !== undefined) return liquid;
  try {
    liquid = Platform.OS === "ios" && isLiquidGlassAvailable() && isGlassEffectAPIAvailable();
  } catch {
    liquid = false;
  }
  return liquid;
}

type Flags = { reduceTransparency: boolean; darker: boolean; highContrast: boolean };
let flags: Flags = { reduceTransparency: false, darker: false, highContrast: false };
const listeners = new Set<() => void>();
let started = false;
function set(key: keyof Flags, value: boolean) {
  if (flags[key] === value) return;
  flags = { ...flags, [key]: value };
  listeners.forEach((listener) => listener());
}
function start() {
  if (started) return;
  started = true;
  const watch = (
    key: keyof Flags,
    read: (() => Promise<boolean>) | undefined,
    event: "reduceTransparencyChanged" | "darkerSystemColorsChanged" | "highTextContrastChanged",
  ) => {
    if (!read) return;
    void read()
      .then((value) => set(key, value))
      .catch(() => {});
    AccessibilityInfo.addEventListener(event, (value: boolean) => set(key, value));
  };
  if (Platform.OS === "ios") {
    watch("reduceTransparency", AccessibilityInfo.isReduceTransparencyEnabled, "reduceTransparencyChanged");
    watch("darker", AccessibilityInfo.isDarkerSystemColorsEnabled, "darkerSystemColorsChanged");
  } else if (Platform.OS === "android") {
    watch("highContrast", AccessibilityInfo.isHighTextContrastEnabled, "highTextContrastChanged");
  }
}
function subscribe(listener: () => void) {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const useFlags = () => useSyncExternalStore(subscribe, () => flags);

/** iOS "Reduce Transparency": draw glass and bars opaque. */
export function useReduceTransparency() {
  return useFlags().reduceTransparency;
}

/** iOS "Increase Contrast" or Android high-contrast text: solid surfaces with a defined edge. */
export function useIncreaseContrast() {
  const current = useFlags();
  return current.darker || current.highContrast;
}

export type Glass = {
  mode: GlassMode;
  /** Draw a 1 pt `line` edge (solid surfaces under Reduce Transparency / Increase Contrast). */
  edge: boolean;
  tokens: ReturnType<typeof glassTokens>;
  dark: boolean;
};

export function useGlass(): Glass {
  const { dark } = useTheme();
  const current = useFlags();
  const env = {
    platform: Platform.OS,
    liquidAvailable: liquidAvailable(),
    reduceTransparency: current.reduceTransparency,
    increaseContrast: current.darker || current.highContrast,
  };
  return {
    mode: resolveGlassMode(env),
    edge: glassNeedsEdge(env),
    tokens: glassTokens(dark),
    dark,
  };
}
