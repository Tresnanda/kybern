// Option rows and the slim search shared by the model sheet (ModelSheet.tsx), the
// composer's permission choice and a Coordinator role's default row.
//
//   [tile] Title                              ✓   one quiet line under the name
//          Detail
//
// Rows are flat on the page (the September look), each a 56 pt target with a small
// tile. The checkmark moves to the chosen row: it fades in and settles from a
// little smaller on the `SELECT` spring (no recoil: a tap carries no energy) and
// fades out of the old row. Reduce Motion keeps the fade.
import { useRef, type ReactNode } from "react";
import { TextInput, View } from "react-native";
import Animated, {
  FadeOut,
  LayoutAnimationConfig,
  ReduceMotion,
  useReducedMotion,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { DURATION, EASE_OUT, SELECT } from "../components/liquid/motion";
import type { ProviderKind } from "../state/protocol";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { maxScale, radius, space, useTheme, useType } from "../ui/theme";

/** The checkmark's entrance: from 0.7 and transparent, settling without recoil. */
function checkEntering(reduced: boolean) {
  return () => {
    "worklet";
    return {
      initialValues: { opacity: 0, transform: [{ scale: reduced ? 1 : 0.7 }] },
      animations: {
        opacity: withTiming(1, { duration: DURATION.state, easing: EASE_OUT, reduceMotion: ReduceMotion.Never }),
        transform: [{ scale: withSpring(1, SELECT) }],
      },
    };
  };
}

/** The trailing checkmark of the chosen option. Mount it only on the chosen row. */
export function SelectionCheck({ color }: { color?: string }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  return (
    <Animated.View entering={checkEntering(reduced)} exiting={FadeOut.duration(DURATION.exit)}>
      <Icon name="checkmark" size={17} color={color ?? colors.ink} />
    </Animated.View>
  );
}

/** A 32 pt tile holding a row's mark or glyph, on `raised`. */
export function OptionTile({ kind, icon, tint }: { kind?: ProviderKind; icon?: IconName; tint?: string }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        width: 32,
        height: 32,
        borderRadius: radius.sm,
        backgroundColor: colors.raised,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {icon ? <Icon name={icon} size={17} color={tint ?? colors.ink} /> : kind ? <ProviderMark kind={kind} size={18} /> : null}
    </View>
  );
}

/**
 * One option row: tile, name, one quiet line, the moving checkmark. Shared by the
 * model list, the permission modes and the agent list so the sheet reads as one.
 */
export function OptionRow({
  title,
  detail,
  leading,
  checked,
  disabled,
  onPress,
  label,
  trailing,
  detailLines = 1,
}: {
  title: string;
  detail?: string | null;
  leading?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  onPress: () => void;
  label?: string;
  trailing?: ReactNode;
  detailLines?: number;
}) {
  return (
    <Tap
      label={label ?? title}
      selected={checked}
      disabled={disabled}
      feedback="highlight"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 56,
        paddingVertical: 10,
      }}
    >
      {leading}
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="label" numberOfLines={1}>
          {title}
        </T>
        {detail ? (
          <T variant="caption" tone="secondary" numberOfLines={detailLines}>
            {detail}
          </T>
        ) : null}
      </View>
      {/* A row that mounts already chosen (the sheet opening, a search) shows its
          check at rest; only a check that moves in later plays its entrance. */}
      <LayoutAnimationConfig skipEntering>
        <View style={{ width: 22, alignItems: "center" }}>{trailing ?? (checked ? <SelectionCheck /> : null)}</View>
      </LayoutAnimationConfig>
    </Tap>
  );
}

/** The slim search heading a list: 36 pt capsule, magnifier, clear button. */
export function SlimSearch({
  value,
  onChangeText,
  placeholder,
  onSubmit,
  onFocus,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  onSubmit?: () => void;
  onFocus?: () => void;
}) {
  const { colors } = useTheme();
  const type = useType();
  const input = useRef<TextInput>(null);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        height: 36,
        paddingStart: 12,
        borderRadius: radius.full,
        backgroundColor: colors.raised,
      }}
    >
      <Icon name="magnifyingglass" size={15} color={colors.secondary} />
      <TextInput
        ref={input}
        value={value}
        onChangeText={onChangeText}
        onSubmitEditing={onSubmit}
        onFocus={onFocus}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        selectionColor={colors.accent}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        accessibilityLabel={placeholder}
        maxFontSizeMultiplier={maxScale("body")}
        underlineColorAndroid="transparent"
        style={[type.subhead, { flex: 1, color: colors.ink, paddingVertical: 0, letterSpacing: 0 }]}
      />
      {value ? (
        <Tap
          label="Clear search"
          feedback="none"
          onPress={() => {
            onChangeText("");
            input.current?.focus();
          }}
          style={{ alignItems: "center" }}
        >
          <Icon name="xmark.circle" size={16} color={colors.muted} />
        </Tap>
      ) : (
        <View style={{ width: space.md }} />
      )}
    </View>
  );
}
