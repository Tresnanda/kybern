// Base primitives. Rules and examples: apps/mobile/docs/design-system.md.
import { Busy } from "./Busy";
import { HugeiconsIcon } from "@hugeicons/react-native";
import { SymbolView } from "expo-symbols";
import { useState, type PropsWithChildren, type ReactNode, type Ref } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type StyleProp,
  type TextInputProps,
  type TextProps,
  type ViewStyle,
} from "react-native";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CSS_EASE_OUT, DURATION } from "../components/liquid/motion";
import {
  CONTENT_MAX_WIDTH,
  MONO,
  gutter,
  maxScale,
  radius,
  space,
  type ColorToken,
  type TypeRole,
  useTextScale,
  useTheme,
  useType,
} from "./theme";
import { glassTokens } from "./glass/mode";
import { scaleMetrics } from "./textScale";
import { Text, TextInput } from "./Text";

export type Tone = Extract<
  ColorToken,
  | "ink"
  | "secondary"
  | "muted"
  | "accent"
  | "positive"
  | "negative"
  | "inverse"
  | "warning"
  | "onProminent"
  | "onAccent"
>;

/**
 * Text in one of the type roles, at the reader's text size. Scales with Dynamic
 * Type up to the role's ceiling. A `fontSize`/`lineHeight` in `style` is written
 * at the default size and scales with the role.
 */
export function T({
  variant = "body",
  tone = "ink",
  style,
  ...props
}: TextProps & { variant?: TypeRole; tone?: Tone }) {
  const { colors } = useTheme();
  const { textScale } = useTextScale();
  const typography = useType();
  return (
    <Text
      maxFontSizeMultiplier={maxScale(variant)}
      {...props}
      style={[
        typography[variant],
        { color: colors[tone] },
        textScale === 1 || !style ? style : scaleMetrics(StyleSheet.flatten(style), textScale),
      ]}
    />
  );
}
export type { IconName } from "./icons";
import { ANDROID_FILLED, androidIcons, type IconName } from "./icons";
/** Icons default to 21 pt, as they always were. */
export const ICON_SIZE = 21;
/**
 * Hugeicons are drawn on a 24-unit grid with ~2 units of padding, where an SF
 * Symbol fills its point size: the glyph grows by this much so the two read at
 * the same optical size beside text.
 */
const HUGEICONS_OPTICAL = 1.08;
/**
 * Hugeicons' stroke, in its 24-unit grid: 1.5 from 18 pt up (the weight that sits
 * beside SF Symbols' regular), a little heavier below so a 12 pt glyph keeps a
 * 1 pt line, as small SF Symbols do.
 */
const hugeiconsStroke = (size: number) => (size >= 18 ? 1.5 : Math.min(2, (1.5 * 18) / size));
/**
 * One icon: the SF Symbol on iOS, its Hugeicons glyph on Android (`ui/icons.ts`).
 * Always decorative: the control around it carries the label.
 */
export function Icon({
  name,
  size = ICON_SIZE,
  color,
}: {
  name: IconName;
  size?: number;
  color?: string;
}) {
  const { colors } = useTheme();
  const tint = color ?? colors.ink;
  if (Platform.OS === "android") {
    const glyph = Math.round(size * HUGEICONS_OPTICAL);
    return (
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
      >
        <HugeiconsIcon
          icon={androidIcons[name]}
          size={glyph}
          color={tint}
          strokeWidth={hugeiconsStroke(size)}
          {...(ANDROID_FILLED.has(name) ? { fill: tint } : null)}
        />
      </View>
    );
  }
  return (
    <SymbolView
      name={name}
      size={size}
      tintColor={tint}
      weight="regular"
      style={{ width: size, height: size }}
    />
  );
}

/**
 * The base pressable: 44 pt minimum target. Pressed things dim to 72 % and
 * shrink to 0.96 (`feedback="scale"`, the default); `"highlight"` (or `static`)
 * only dims; `"none"` leaves feedback to the child. Column layouts center their
 * content; rows (`flexDirection: "row"`) keep their own alignment.
 */
export function Tap({
  ref,
  children,
  onPress,
  onPressIn,
  onLongPress,
  label,
  hint,
  style,
  disabled,
  selected,
  expanded,
  feedback,
  hitSlop,
  dimWhenDisabled = true,
  pressScale = 0.96,
  actions,
  static: isStatic = false,
}: PropsWithChildren<{
  ref?: Ref<View>;
  onPress?: (event: GestureResponderEvent) => void;
  /** A finger went down: start work the press will need (a thread's fetch), before it ends. */
  onPressIn?: () => void;
  onLongPress?: (event: GestureResponderEvent) => void;
  label: string;
  hint?: string;
  style?: StyleProp<ViewStyle>;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
  feedback?: "scale" | "highlight" | "none";
  /** Grow the target past a small visual (keep the visual small, the target 44). */
  hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
  /** Off for glass: a translucent material must stay opaque, so the caller dims its content instead. */
  dimWhenDisabled?: boolean;
  /** How far `feedback="scale"` shrinks: 0.96 for buttons, 0.97 for a card. */
  pressScale?: number;
  /** Extra screen-reader actions, for controls a reader can't reach inside this one (a card's ↗, its long-press items). */
  actions?: readonly { name: string; label: string; onPress: () => void }[];
  /** @deprecated Use `feedback="highlight"`. */
  static?: boolean;
}>) {
  const [pressed, setPressed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const reduced = useReducedMotion();
  const flat = StyleSheet.flatten(style) ?? {};
  const mode = feedback ?? (isStatic ? "highlight" : "scale");
  const base = typeof flat.opacity === "number" ? flat.opacity : 1;
  return (
    <Pressable
      ref={ref}
      // The Pressable is what sits in the parent's row, so it takes the sizing the caller asked of the Tap: a chip
      // with `flexShrink` shrinks (and truncates its text) instead of running past the row and under its neighbour.
      style={{ flex: flat.flex, alignSelf: flat.alignSelf, flexShrink: flat.flexShrink, minWidth: flat.minWidth }}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled, selected, expanded }}
      accessibilityActions={actions?.map(({ name, label }) => ({ name, label }))}
      onAccessibilityAction={actions ? (event) => actions.find((a) => a.name === event.nativeEvent.actionName)?.onPress() : undefined}
      disabled={disabled}
      onPress={onPress}
      onLongPress={onLongPress}
      onPressIn={() => {
        setPressed(true);
        onPressIn?.();
      }}
      onPressOut={() => setPressed(false)}
      // Trackpad/pointer feedback on iPad; touch devices never fire these.
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      hitSlop={hitSlop ?? (Platform.OS === "android" ? 2 : undefined)}
      pressRetentionOffset={16}
    >
      <Animated.View
        style={[
          {
            minHeight: 44,
            minWidth: 44,
            justifyContent: flat.flexDirection?.startsWith("row")
              ? undefined
              : "center",
          },
          style,
          {
            // The caller's own opacity (an offline thread row's 0.55) is the base the press and hover feedback
            // multiply; written after `style`, a plain value here used to replace it. Disabled is one dim, not two.
            opacity: disabled
              ? Math.min(base, dimWhenDisabled ? 0.38 : 1)
              : base * (mode !== "none" && pressed ? 0.72 : mode !== "none" && hovered ? 0.9 : 1),
            transform: [
              {
                scale: mode === "scale" && pressed && !reduced ? pressScale : 1,
              },
            ],
            transitionProperty: ["transform", "opacity"],
            transitionDuration: 120,
            transitionTimingFunction: CSS_EASE_OUT,
          },
        ]}
      >
        {children}
      </Animated.View>
    </Pressable>
  );
}

/** A 44 pt icon-only button. `filled` is the composer's send disc. */
export function IconButton({
  name,
  label,
  onPress,
  filled = false,
  disabled,
  color,
  size,
}: {
  name: IconName;
  label: string;
  onPress: () => void;
  filled?: boolean;
  disabled?: boolean;
  color?: string;
  size?: number;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={label}
      onPress={onPress}
      disabled={disabled}
      style={{
        width: 44,
        height: 44,
        alignItems: "center",
        borderRadius: radius.full,
        backgroundColor: filled ? colors.ink : undefined,
      }}
    >
      <Icon
        name={name}
        size={size}
        color={filled ? colors.inverse : (color ?? colors.ink)}
      />
    </Tap>
  );
}

/**
 * Buttons, September style: 52 pt, 18 pt corners.
 * - `prominent`: ink fill, inverse text (the old default button).
 * - `tinted` (default): `raised` fill, ink text (the old secondary button).
 * - `plain`: ink text, no fill.
 * - `destructive`: red fill, inverse text (the old danger button).
 * `size` "medium" (40 pt) and "small" (32 pt, target grows to 44) keep the
 * same fills for inline actions.
 */
export type ButtonRole = "prominent" | "tinted" | "plain" | "destructive";
export function Button({
  children,
  onPress,
  busy,
  disabled,
  role = "tinted",
  size = "large",
  capsule = false,
  icon,
  mark,
  label,
}: PropsWithChildren<{
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  role?: ButtonRole;
  size?: "large" | "medium" | "small";
  /** Fully round, semibold, its quiet fill made for a floating surface: the answers on a panel and what a card asks for. */
  capsule?: boolean;
  icon?: IconName;
  /** A brand's mark in the icon's place, drawn in the button's ink. */
  mark?: (color: string) => ReactNode;
  /** Accessible name when the visible text alone says too little. */
  label?: string;
}>) {
  const { colors, dark } = useTheme();
  const fill =
    role === "prominent"
      ? colors.ink
      : role === "destructive"
        ? colors.negative
        : role === "tinted"
          ? capsule
            ? glassTokens(dark).well
            : colors.raised
          : undefined;
  const inverse = role === "prominent" || role === "destructive";
  const ink = inverse ? colors.inverse : colors.ink;
  const large = size === "large";
  const filled = fill !== undefined;
  return (
    <Tap
      label={label ?? (typeof children === "string" ? children : "Continue")}
      onPress={onPress}
      disabled={disabled || busy}
      dimWhenDisabled={!(capsule && busy)}
      hitSlop={size === "small" ? { top: 6, bottom: 6 } : size === "medium" ? { top: 4, bottom: 4 } : undefined}
      style={{
        minHeight: large ? 52 : size === "small" ? 32 : 40,
        borderRadius: capsule ? radius.full : large ? 18 : size === "small" ? 12 : 14,
        paddingHorizontal: filled ? (large ? 20 : size === "small" ? 12 : 14) : 0,
        backgroundColor: fill,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
      }}
    >
      {busy ? (
        <Busy color={ink} />
      ) : (
        mark?.(ink) ?? (icon && <Icon name={icon} color={ink} size={large ? 18 : 16} />)
      )}
      <T variant="label" tone={inverse ? "inverse" : "ink"} numberOfLines={1} style={capsule ? { fontWeight: "600" } : undefined}>
        {children}
      </T>
    </Tap>
  );
}

/**
 * A labelled text input. Tracking is always 0: a letter-spaced input once
 * leaked its kern into recycled fields' placeholders. `variant="code"` is the
 * pairing code entry: monospaced tabular figures at 28 pt.
 */
export function Field({
  label,
  error,
  hideLabel = false,
  variant = "default",
  ...props
}: TextInputProps & {
  label: string;
  error?: string;
  hideLabel?: boolean;
  variant?: "default" | "code";
}) {
  const { colors } = useTheme();
  const typography = useType();
  const { textScale } = useTextScale();
  const code = variant === "code";
  return (
    <View style={{ gap: space.sm }}>
      {!hideLabel && <T variant="label">{label}</T>}
      <TextInput
        underlineColorAndroid="transparent"
        maxFontSizeMultiplier={maxScale("body")}
        {...(code
          ? {
              keyboardType: "number-pad" as const,
              textContentType: "oneTimeCode" as const,
              autoComplete: "one-time-code" as const,
            }
          : null)}
        {...props}
        accessibilityLabel={label}
        placeholderTextColor={colors.muted}
        selectionColor={colors.accent}
        style={[
          typography.body,
          code &&
            scaleMetrics(
              {
                fontFamily: MONO,
                fontSize: 28,
                lineHeight: 34,
                fontVariant: ["tabular-nums" as const],
              },
              textScale,
            ),
          {
            color: colors.ink,
            backgroundColor: colors.surface,
            borderWidth: 1,
            borderColor: error ? colors.negative : colors.line,
            borderRadius: 16,
            padding: 15,
            minHeight: 52,
          },
          props.style,
          { letterSpacing: 0 },
        ]}
      />
      {error && (
        <T variant="caption" tone="negative">
          {error}
        </T>
      )}
    </View>
  );
}

/**
 * A flat row on the page: icon, title, detail, chevron. `compact` is the sheet
 * row (48–52 pt: 20 pt icon, 15 pt title, 12 pt detail); `accent` tints an
 * action row ("+ Add project").
 */
export function Row({
  title,
  label,
  detail,
  detailLines,
  icon,
  onPress,
  trailing,
  danger,
  compact,
  accent,
  disabled,
}: {
  title: string;
  /** Accessible name when the title alone says too little. */
  label?: string;
  detail?: string;
  detailLines?: number;
  icon?: IconName;
  onPress?: () => void;
  trailing?: ReactNode;
  danger?: boolean;
  compact?: boolean;
  accent?: boolean;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const tone = danger ? "negative" : accent ? "accent" : "ink";
  const inner = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: compact ? 12 : 14,
        paddingVertical: compact ? 6 : 15,
        minHeight: compact ? 48 : undefined,
      }}
    >
      {icon && (
        <Icon
          name={icon}
          size={compact ? 20 : undefined}
          color={danger ? colors.negative : accent ? colors.accent : colors.secondary}
        />
      )}
      <View style={{ flex: 1, gap: compact ? 1 : 3 }}>
        <T variant="label" tone={tone} numberOfLines={compact ? 1 : undefined}>
          {title}
        </T>
        {detail && (
          <T variant="caption" tone="secondary" numberOfLines={detailLines} style={compact ? { fontSize: 12, lineHeight: 16 } : undefined}>
            {detail}
          </T>
        )}
      </View>
      {trailing ??
        (onPress && (
          <Icon name="chevron.right" size={13} color={colors.muted} />
        ))}
    </View>
  );
  return onPress ? (
    <Tap onPress={onPress} label={label ?? title} disabled={disabled} feedback={compact ? "highlight" : undefined} style={compact ? { marginHorizontal: -12, paddingHorizontal: 12, borderRadius: radius.md } : undefined}>
      {inner}
    </Tap>
  ) : (
    inner
  );
}
/** A titled block of rows: a bold section header over the rows, 26 pt below. */
export function Group({
  title,
  children,
}: PropsWithChildren<{ title?: string }>) {
  return (
    <View style={{ gap: 6, marginBottom: 26 }}>
      {title && (
        <T variant="sectionHeader" accessibilityRole="header" style={{ marginBottom: space.xs }}>
          {title}
        </T>
      )}
      {children}
    </View>
  );
}

/**
 * A scrolling page in the 760 pt content column, 24 pt padding. `grouped` is
 * accepted for older call sites and draws the same plain page.
 */
export function Page({
  children,
  scroll = true,
  grouped = false,
}: PropsWithChildren<{ scroll?: boolean; grouped?: boolean }>) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  void grouped;
  const background = colors.background;
  const content = {
    padding: 24,
    paddingBottom: insets.bottom + 28,
    width: "100%" as const,
    maxWidth: CONTENT_MAX_WIDTH,
    alignSelf: "center" as const,
  };
  return scroll ? (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: background }}
      contentContainerStyle={content}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      {children}
    </ScrollView>
  ) : (
    <View style={[{ flex: 1, backgroundColor: background }, content]}>
      {children}
    </View>
  );
}

/** An empty state's one action: a small tinted pill. `label` is its spoken name when the title alone loses detail. */
export type EmptyAction = { title: string; onPress: () => void; label?: string; icon?: IconName; disabled?: boolean };

/**
 * Empty states, the Apple way (HIG "Content unavailable"). `screen` (default):
 * centred in the free space (give the scroller `flexGrow: 1`), a calm 36 pt
 * glyph in `secondary` with no tile behind it, a 20 pt semibold headline, one
 * line of help in `secondary`, and at most one action as a small tinted pill.
 * One per screen: when every section is empty, show this alone, with no
 * section headers or intro above it. `inline`: one empty group inside a
 * screen that has content; a single quiet caption line, with an optional
 * plain action at its end.
 */
export function Empty({
  icon = "tray",
  title,
  detail,
  action,
  variant = "screen",
}: {
  icon?: IconName;
  title: string;
  detail?: string;
  action?: EmptyAction | ReactNode;
  variant?: "screen" | "inline";
}) {
  const { colors } = useTheme();
  if (variant === "inline")
    return action ? (
      // A filtered group with nothing in it: the line, then one plain action at the end.
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.md,
          minHeight: 44,
          paddingHorizontal: space.lg,
        }}
      >
        <T variant="footnote" tone="muted" style={{ flex: 1 }}>
          {title}
        </T>
        {isEmptyAction(action) ? (
          <Button role="plain" size="small" disabled={action.disabled} onPress={action.onPress} label={action.label}>
            {action.title}
          </Button>
        ) : (
          action
        )}
      </View>
    ) : (
      <View style={{ paddingVertical: space.sm, paddingHorizontal: space.lg }}>
        <T variant="footnote" tone="muted">
          {title}
        </T>
      </View>
    );
  return (
    <View
      style={{
        flexGrow: 1,
        minHeight: 260,
        justifyContent: "center",
        alignItems: "center",
        paddingHorizontal: space.lg,
        // A little more room below than above: the group sits just over the optical centre, as iOS places it.
        paddingTop: space["2xl"],
        paddingBottom: space["2xl"] + space.xl,
      }}
    >
      <Icon name={icon} size={36} color={colors.secondary} />
      <T
        variant="headline"
        accessibilityRole="header"
        style={{ textAlign: "center", marginTop: space.lg, maxWidth: 320 }}
      >
        {title}
      </T>
      {detail ? (
        <T variant="subhead" tone="secondary" style={{ textAlign: "center", marginTop: space.xs, maxWidth: 300 }}>
          {detail}
        </T>
      ) : null}
      {action ? (
        <View style={{ marginTop: space.lg }}>
          {isEmptyAction(action) ? (
            <Button role="tinted" size="small" icon={action.icon} disabled={action.disabled} onPress={action.onPress} label={action.label}>
              {action.title}
            </Button>
          ) : (
            action
          )}
        </View>
      ) : null}
    </View>
  );
}

function isEmptyAction(action: unknown): action is EmptyAction {
  return typeof action === "object" && action !== null && "onPress" in action && "title" in action;
}

// ErrorBanner lives with the other forms of a failure (ui/Problem.tsx); it is exported here so screens keep one import.
export { ErrorBanner } from "./Problem";
export const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: 10 },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  column: { gap: 16 },
});
