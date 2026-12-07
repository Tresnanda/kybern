// Appearance, as September drew it: the System / Light / Dark track and the
// palette's one line, then the text size on this phone.
import { View } from "react-native";
import { SectionFooter } from "../../ui/List";
import { Group, T, Tap } from "../../ui/primitives";
import { StepSlider } from "../../ui/StepSlider";
import { TEXT_SCALES, textScaleLabel } from "../../ui/textScale";
import { useTextScale, useTheme, type Appearance } from "../../ui/theme";
import { Text } from "../../ui/Text";

export const APPEARANCE_LABELS: Record<Appearance, string> = {
  system: "Match device",
  light: "Light",
  dark: "Dark",
};

export function AppearanceSettings() {
  const { appearance, setAppearance, colors } = useTheme();
  const { textScale, setTextScale } = useTextScale();
  // The end marks stay one size, so the control itself never moves under the finger.
  const mark = (fontSize: number) => (
    <Text allowFontScaling={false} style={{ fontSize, fontWeight: "500", color: colors.secondary, width: 22, textAlign: "center" }}>
      A
    </Text>
  );
  return (
    <>
      <Group title="Appearance">
        <View
          accessibilityRole="radiogroup"
          accessibilityLabel="Appearance"
          style={{ flexDirection: "row", padding: 4, borderRadius: 20, backgroundColor: colors.raised }}
        >
          {(["system", "light", "dark"] as Appearance[]).map((value) => (
            <View key={value} style={{ flex: 1 }}>
              <Tap
                label={`Use ${APPEARANCE_LABELS[value].toLowerCase()} appearance`}
                selected={value === appearance}
                onPress={() => setAppearance(value)}
                style={{ borderRadius: 16, alignItems: "center", backgroundColor: value === appearance ? colors.surface : undefined }}
              >
                <T variant="label">{value.charAt(0).toUpperCase() + value.slice(1)}</T>
              </Tap>
            </View>
          ))}
        </View>
        <T variant="caption" tone="secondary" style={{ marginTop: 12 }}>
          Ink · Clean whites and neutral charcoal.
        </T>
      </Group>
      <Group title="Text size">
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 12 }}>
            <T variant="prose" style={{ flex: 1 }}>
              The quick reply looks like this.
            </T>
            <T variant="caption" tone="secondary" style={{ fontVariant: ["tabular-nums"] }}>
              {textScaleLabel(textScale)}
            </T>
          </View>
          <StepSlider
            label="Text size"
            steps={TEXT_SCALES.length}
            index={TEXT_SCALES.indexOf(textScale)}
            valueText={textScaleLabel(textScale)}
            onChange={(index) => setTextScale(TEXT_SCALES[index]!)}
            leading={mark(13)}
            trailing={mark(21)}
          />
        </View>
        <SectionFooter>Applies to conversations, lists and menus on this phone, on top of your device's text size.</SectionFooter>
      </Group>
    </>
  );
}
