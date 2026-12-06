import * as SecureStore from "expo-secure-store";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react";
import {
  Appearance as NativeAppearance,
  Platform,
  useColorScheme,
} from "react-native";
import {
  DEFAULT_TEXT_SCALE,
  parseTextScale,
  scaleTypeTable,
  type TextScale,
} from "./textScale";

// Ink palette (the September 2026 look). Pages are plain `background`; `grouped`
// and `card` are kept as names for newer screens but draw like the old page and
// `raised` fill, so nothing turns into grey settings cards.
const light = {
  background: "#FFFFFF",
  grouped: "#FFFFFF",
  surface: "#FFFFFF",
  card: "#F2F2F2",
  raised: "#F2F2F2",
  ink: "#1A1C1F",
  secondary: "#666666",
  muted: "#777777",
  line: "#E5E5E5",
  inverse: "#FFFFFF",
  accent: "#0969DA",
  accentSoft: "#EAF3FF",
  /** The ink-filled button. */
  prominent: "#1A1C1F",
  onProminent: "#FFFFFF",
  /** Text on an `accent` fill (count badges). */
  onAccent: "#FFFFFF",
  positive: "#008A38",
  negative: "#BA2623",
  negativeSoft: "#FCEBEA",
  warning: "#856014",
  warningSoft: "#FAF2DF",
  /** Kept for older callers: the model sheet pins with `accent` now (stars are banned). */
  star: "#E8800C",
  code: "#F5F5F5",
  /** Dialog backdrop. Sheets use `scrim` (32 % light, 48 % dark), menus `scrimLight` (20 % / 36 %). */
  backdrop: "#00000066",
  scrim: "#00000052",
  scrimLight: "#00000033",
  /** Bar tint over blur (iOS) and the opaque bar fill (Android). */
  chrome: "#FFFFFFB8",
};
const dark: typeof light = {
  background: "#181818",
  grouped: "#181818",
  surface: "#202020",
  card: "#2B2B2B",
  raised: "#2B2B2B",
  ink: "#FFFFFF",
  secondary: "#B3B3B3",
  muted: "#999999",
  line: "#373737",
  inverse: "#181818",
  accent: "#339CFF",
  accentSoft: "#203247",
  prominent: "#FFFFFF",
  onProminent: "#181818",
  onAccent: "#FFFFFF",
  positive: "#40C977",
  negative: "#FA423E",
  negativeSoft: "#3A2222",
  warning: "#DFBD7C",
  warningSoft: "#383024",
  star: "#FF9F0A",
  code: "#222222",
  backdrop: "#00000088",
  // Black over a near-black page needs about twice the light theme's alpha to
  // read as dimmed at all (a 20 % menu scrim was invisible on Android dark).
  scrim: "#0000007A",
  scrimLight: "#0000005C",
  chrome: "#181818B8",
};
export type Colors = typeof light;
export type ColorToken = keyof Colors;
export type Appearance = "system" | "light" | "dark";
const ThemeContext = createContext({
  colors: light,
  dark: false,
  appearance: "system" as Appearance,
  setAppearance: (_: Appearance) => {},
});
export function ThemeProvider({ children }: PropsWithChildren) {
  const system = useColorScheme();
  const [appearance, updateAppearance] = useState<Appearance>("system");
  useEffect(() => {
    if (Platform.OS !== "web")
      void SecureStore.getItemAsync("kybern.ink.appearance")
        .then((value) => {
          if (value === "system" || value === "light" || value === "dark")
            updateAppearance(value);
        })
        .catch(() => {});
  }, []);
  useEffect(() => {
    NativeAppearance.setColorScheme(
      appearance === "system" ? "unspecified" : appearance,
    );
  }, [appearance]);
  const setAppearance = (value: Appearance) => {
    updateAppearance(value);
    if (Platform.OS !== "web")
      void SecureStore.setItemAsync("kybern.ink.appearance", value).catch(
        () => {},
      );
  };
  const isDark =
    appearance === "dark" || (appearance === "system" && system === "dark");
  return (
    <ThemeContext.Provider
      value={{
        colors: isDark ? dark : light,
        dark: isDark,
        appearance,
        setAppearance,
      }}
    >
      <TextScaleProvider>{children}</TextScaleProvider>
    </ThemeContext.Provider>
  );
}
export const useTheme = () => useContext(ThemeContext);

// The reader's text size, on this device only (never synced to a computer).
// Its own context, so changing it re-renders text and not every colour reader.
const TEXT_SCALE_KEY = "kybern.ink.textSize";
const TextScaleContext = createContext({
  textScale: DEFAULT_TEXT_SCALE as TextScale,
  setTextScale: (_: TextScale) => {},
});
function TextScaleProvider({ children }: PropsWithChildren) {
  const [textScale, updateTextScale] = useState<TextScale>(DEFAULT_TEXT_SCALE);
  useEffect(() => {
    if (Platform.OS !== "web")
      void SecureStore.getItemAsync(TEXT_SCALE_KEY)
        .then((value) => updateTextScale(parseTextScale(value)))
        .catch(() => {});
  }, []);
  const value = useMemo(
    () => ({
      textScale,
      setTextScale: (next: TextScale) => {
        updateTextScale(next);
        if (Platform.OS !== "web")
          void SecureStore.setItemAsync(TEXT_SCALE_KEY, String(next)).catch(
            () => {},
          );
      },
    }),
    [textScale],
  );
  return (
    <TextScaleContext.Provider value={value}>
      {children}
    </TextScaleContext.Provider>
  );
}
/** The in-app text size multiplier (1 by default). The system font scale applies on top. */
export const useTextScale = () => useContext(TextScaleContext);
/** The type scale at the reader's text size; the same objects for every caller at one size. */
export const useType = () => scaleTypeTable(type, useContext(TextScaleContext).textScale);

/**
 * Spacing (the September scale: xs 4, sm 8, md 12, lg 20, xl 28, xxl 40). The
 * `2xs`/`2xl`/`3xl` names newer screens use sit on the same steps.
 */
export const space = {
  "2xs": 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 20,
  xl: 28,
  xxl: 40,
  "2xl": 40,
  "3xl": 48,
} as const;
/** Page side margin: 24, as every page had. */
export const gutter = (_width: number) => 24;
/** Readable content column. */
export const CONTENT_MAX_WIDTH = 760;

/**
 * Corner radii. Nested surfaces are concentric: inner = outer − padding (a menu
 * row inside a `lg` menu with 6 pt padding is `md`). Never use other values.
 */
export const radius = {
  xs: 6,
  sm: 10,
  md: 16,
  lg: 18,
  xl: 28,
  full: 999,
} as const;

/** Monospace for commands, paths, branches, code: Menlo on iOS, monospace on Android. */
export const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

/**
 * Type scale: the September look. `display` 40 light, `title` 28, `heading` 20,
 * `body` 17/26, `label` 15, `caption` 13. The newer role names map onto those
 * steps (largeTitle = display, headline = heading, footnote/sectionHeader =
 * caption, subhead/callout ≈ label/body) so every screen reads the same.
 */
const scale = {
  largeTitle: { fontSize: 40, lineHeight: 45, letterSpacing: -1.8, fontWeight: "400" },
  title: { fontSize: 28, lineHeight: 34, letterSpacing: -0.8, fontWeight: "500" },
  headline: { fontSize: 20, lineHeight: 27, letterSpacing: -0.4, fontWeight: "600" },
  body: { fontSize: 17, lineHeight: 26, fontWeight: "400" },
  /** Long-form reading (assistant answers, note bodies). */
  prose: { fontSize: 17, lineHeight: 26, fontWeight: "400" },
  callout: { fontSize: 16, lineHeight: 24, fontWeight: "400" },
  subhead: { fontSize: 15, lineHeight: 21, fontWeight: "400" },
  /** Control labels: buttons, chips, row titles. */
  label: { fontSize: 15, lineHeight: 21, fontWeight: "500" },
  footnote: { fontSize: 13, lineHeight: 19, fontWeight: "400" },
  sectionHeader: { fontSize: 13, lineHeight: 19, fontWeight: "400" },
  caption: { fontSize: 13, lineHeight: 19, fontWeight: "400" },
  /** Inline machine text in rows: commands, paths, branches. */
  code: { fontSize: 13, lineHeight: 19, fontFamily: MONO, fontWeight: "400" },
  /** Blocks of code and terminal-like output. */
  mono: { fontSize: 13, lineHeight: 21, fontFamily: MONO, fontWeight: "400" },
} as const;
export const type = {
  ...scale,
  display: scale.largeTitle,
  heading: scale.headline,
} as const;
export type TypeRole = keyof typeof type;
/** Dynamic Type ceiling per role: rows and titles stop at 160 %, reading text at 200 %. */
export const maxScale = (role: TypeRole) =>
  role === "body" || role === "prose" || role === "callout" ? 2 : 1.6;
