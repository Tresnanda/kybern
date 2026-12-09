// Chip: a small capsule that names one fact of a card ("💻 fedora", "✳ Haiku 5.5"), on `raised`. `outlined` is the one
// chip that is a control rather than a fact ("More"): a hairline and no fill, so it reads as something to press.
//
//   ( 💻 fedora )  ( ✳ Haiku 5.5 )  ( More ⌄ )
//   28 pt, radius full, 10 pt sides, 14 pt glyph, `caption` 500, 6 pt apart, 44 pt targets through hitSlop.
import type { ReactNode } from "react";
import { View } from "react-native";
import { Icon, T, Tap, type IconName } from "./primitives";
import { radius, useTheme } from "./theme";

export const CHIP_HEIGHT = 28;
/** Grows a 28 pt chip's target to 44 pt. */
export const CHIP_SLOP = { top: 8, bottom: 8, left: 3, right: 3 };

export function ChipFace({ icon, leading, label, trailing, outlined = false }: { icon?: IconName; leading?: ReactNode; label: string; trailing?: IconName; outlined?: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: CHIP_HEIGHT,
        paddingHorizontal: 10,
        borderRadius: radius.full,
        backgroundColor: outlined ? undefined : colors.raised,
        borderWidth: outlined ? 1 : 0,
        borderColor: colors.line,
        maxWidth: "100%",
      }}
    >
      {leading ?? (icon ? <Icon name={icon} size={14} color={colors.secondary} /> : null)}
      <T variant="caption" numberOfLines={1} style={{ fontWeight: "500", flexShrink: 1 }}>
        {label}
      </T>
      {trailing ? <Icon name={trailing} size={11} color={colors.muted} /> : null}
    </View>
  );
}

/** A chip; pressable when it has `onPress`. Wrap a `ChipFace` in a `MenuButton` for a chip that opens a menu. */
export function Chip({ onPress, spoken, disabled, ...face }: Parameters<typeof ChipFace>[0] & { onPress?: () => void; spoken?: string; disabled?: boolean }) {
  if (!onPress)
    return (
      <View accessible accessibilityLabel={spoken ?? face.label} style={{ flexShrink: 1 }}>
        <ChipFace {...face} />
      </View>
    );
  return (
    <Tap label={spoken ?? face.label} onPress={onPress} disabled={disabled} hitSlop={CHIP_SLOP} style={{ minHeight: CHIP_HEIGHT, minWidth: 0, flexShrink: 1 }}>
      <ChipFace {...face} />
    </Tap>
  );
}
