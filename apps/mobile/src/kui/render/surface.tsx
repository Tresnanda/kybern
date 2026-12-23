// The grouped list every block shares: one quiet surface, hairlines between its rows from the text edge to the end,
// whole-row press feedback on touch-down. Choice, project rows and lists of them are all this.
//
//   ┌ group (raised on the page, radius 16; no surface inside a card) ──┐
//   │ 16 [mark 22] 12 [title ……………………………………] 8 [trailing] 16          │ ≥ 52
//   │                 └ hairline ─────────────────────────────────────── │
//   └───────────────────────────────────────────────────────────────────┘
import { createContext, useContext, useState, type PropsWithChildren, type ReactNode } from "react";
import { Pressable, View, type AccessibilityProps, type ViewStyle } from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { CSS_EASE_OUT, DURATION } from "../../components/liquid/motion";
import { Icon, T } from "../../ui/primitives";
import { radius, useTheme, type TypeRole } from "../../ui/theme";
import { alpha, Body, Deeper, useDepth, useLines, useWidth, Width } from "./context";

export const ROW_PAD = 16;
/** The leading glyph or mark's column, and the space after it. */
export const LEAD = 22;
export const LEAD_GAP = 12;

/** The smallest target on Android; iOS asks for 44. */
export const TARGET = 48;

/** Whether what is drawn here is inside a surface: a surface never sits inside another. */
export const useInset = () => useDepth() > 0;
const RowPadContext = createContext<number>(ROW_PAD);
/** The space beside a row's content: none for rows that stand flat on a card's own text edge. */
export const useRowPad = () => useContext(RowPadContext);

/** Grouped rows on one surface; inside a card, which is a surface already, the same rows and hairlines without one. */
export function GroupSurface({ children, style }: PropsWithChildren<{ style?: ViewStyle }>) {
  const { colors } = useTheme();
  const flat = useInset();
  return (
    <RowPadContext.Provider value={flat ? 0 : ROW_PAD}>
      <Deeper>
        <View style={[{ minWidth: 0 }, flat ? null : { borderRadius: radius.md, borderCurve: "continuous", backgroundColor: colors.raised, overflow: "hidden" }, style]}>{children}</View>
      </Deeper>
    </RowPadContext.Provider>
  );
}

const SheetContext = createContext(false);
/** On a sheet's open ground: a plain card there is a section of it, and figures split it into columns. */
export const useSheet = () => useContext(SheetContext) && !useInset();

/** Anywhere on a sheet, also inside its sections. */
export const useOnSheet = () => useContext(SheetContext);

/** The page a composed answer stands on: an outline and room. One per block; nothing inside it draws another. */
export const SHEET = { pad: 16, gap: 18 } as const;
export function Sheet({ pad = SHEET.pad, style, children }: PropsWithChildren<{ pad?: number; style?: ViewStyle }>) {
  const { colors, dark } = useTheme();
  const width = useWidth();
  return (
    <SheetContext.Provider value>
      <View style={[{ minWidth: 0, borderRadius: radius.lg, borderCurve: "continuous", borderWidth: 1, borderColor: alpha(colors.ink, dark ? 0.14 : 0.11), backgroundColor: dark ? alpha(colors.ink, 0.03) : undefined, paddingHorizontal: SHEET.pad, paddingVertical: pad }, style]}>
        <Width value={width - SHEET.pad * 2 - 2}>
          <Body value="callout">{children}</Body>
        </Width>
      </View>
    </SheetContext.Provider>
  );
}

/** Between two columns. */
export function Upright() {
  const { hair } = useLines();
  return <View style={{ width: 1, alignSelf: "stretch", backgroundColor: hair }} />;
}

/** Between two rows, from `inset` to the end. */
export function Hairline({ inset = ROW_PAD }: { inset?: number }) {
  const { hair } = useLines();
  return <View style={{ height: 1, marginStart: inset, backgroundColor: hair }} />;
}

/** Between two rows of a group, from their words. */
export const GroupLine = () => <Hairline inset={useRowPad() + LEAD + LEAD_GAP} />;

/**
 * A row that answers the finger at once: the fill is there on touch-down (80 ms) and lets go in 200. `bleed` grows the
 * highlight past the content of a row that has no surface of its own. `fill`: as tall as its cell, for a card beside taller ones.
 */
export function PressRow({
  onPress,
  onLongPress,
  disabled,
  style,
  bleed,
  fill: tall = false,
  children,
  ...a11y
}: PropsWithChildren<{ onPress?: () => void; onLongPress?: () => void; disabled?: boolean; style?: ViewStyle; bleed?: number; fill?: boolean } & AccessibilityProps>) {
  const [pressed, setPressed] = useState(false);
  const { pressed: fill } = useLines();
  const pad = useRowPad();
  const out = bleed ?? (pad ? 0 : 8);
  return (
    <Pressable {...a11y} style={tall ? { flexGrow: 1 } : undefined} disabled={disabled || (!onPress && !onLongPress)} onPress={onPress} onLongPress={onLongPress} onPressIn={() => setPressed(true)} onPressOut={() => setPressed(false)} pressRetentionOffset={16}>
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: -out,
          right: -out,
          borderRadius: out ? radius.sm : 0,
          backgroundColor: fill,
          opacity: pressed ? 1 : 0,
          transitionProperty: "opacity",
          transitionDuration: pressed ? DURATION.pressIn : DURATION.pressOut,
          transitionTimingFunction: CSS_EASE_OUT,
        }}
      />
      <View style={tall ? [{ flexGrow: 1 }, style] : style}>{children}</View>
    </Pressable>
  );
}

/** A label and the value it stands for on one line, the value whole at the end: a long label wraps beside it, so a value
 *  that changes never moves anything. */
export function LabelLine({ label, value }: { label?: string; value: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
      {label ? (
        <T variant="label" style={{ flex: 1, minWidth: 0 }}>
          {label}
        </T>
      ) : null}
      {value ? (
        <T variant="subhead" tone="secondary" style={{ maxWidth: label ? "60%" : "100%", flexShrink: 0, fontVariant: ["tabular-nums"], fontWeight: "500", textAlign: label ? "right" : "left" }}>
          {value}
        </T>
      ) : null}
    </View>
  );
}

/** A mark beside the first line of a text: as tall as that line is at the reader's text size, the mark in its middle. */
export function LineMark({ variant, width, children, style }: PropsWithChildren<{ variant: TypeRole; width: number; style?: ViewStyle }>) {
  return (
    <View style={[{ width }, style]}>
      <T variant={variant} accessible={false} importantForAccessibility="no">
        {"\u200B"}
      </T>
      <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "center" }}>{children}</View>
    </View>
  );
}

/** A part that moves to its new value. A CSS transition does not hear Reduce Motion, so under it the part is simply there. */
export function useTravel(duration: number) {
  return { transitionProperty: "transform" as const, transitionDuration: useReducedMotion() ? 0 : duration, transitionTimingFunction: CSS_EASE_OUT };
}

/** A round selection mark: an empty ring that says "pick one", filled with a check once picked. `quiet`: another was
 *  picked, so the ring steps away. It animates only when the value changes under the reader, never when the row is
 *  drawn again. */
export function Mark({ on, quiet = false, size = LEAD }: { on: boolean; quiet?: boolean; size?: number }) {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  const move = { transitionProperty: ["opacity", "transform"] as ("opacity" | "transform")[], transitionDuration: DURATION.press, transitionTimingFunction: CSS_EASE_OUT };
  return (
    <View style={{ width: size, height: size, flexShrink: 0 }}>
      <Animated.View style={{ position: "absolute", width: size, height: size, borderRadius: size / 2, borderWidth: 1.5, borderColor: dark ? "#8C8C8C" : "#8A8A8A", opacity: on || quiet ? 0 : 1, transitionProperty: "opacity", transitionDuration: DURATION.press }} />
      <Animated.View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.accent, alignItems: "center", justifyContent: "center", opacity: on ? 1 : 0, transform: [{ scale: on || reduced ? 1 : 0.9 }], ...move }}>
        <Icon name="checkmark" size={Math.round(size * 0.62)} color={dark ? "#0B1520" : "#FFFFFF"} />
      </Animated.View>
    </View>
  );
}

/** A disclosure chevron where a row's glyph stands, a quarter turn down when open; drawn again it is where it was. */
export function Turn({ open }: { open: boolean }) {
  const { colors } = useTheme();
  const travel = useTravel(DURATION.state);
  return (
    <Animated.View style={[{ width: LEAD, alignItems: "center", transform: [{ rotate: open ? "90deg" : "0deg" }] }, travel]}>
      <Icon name="chevron.right" size={14} color={colors.secondary} />
    </Animated.View>
  );
}

export const RowLine = ({ children, style }: { children: ReactNode; style?: ViewStyle }) => (
  <View style={[{ flexDirection: "row", alignItems: "center", gap: LEAD_GAP, minHeight: 52, paddingHorizontal: useRowPad(), paddingVertical: 10 }, style]}>{children}</View>
);
