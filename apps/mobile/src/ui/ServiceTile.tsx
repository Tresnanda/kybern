// A sandbox service's own logo on its tile, the same as the desktop's (`apps/gpuix/src/sandboxes/ServiceTile.tsx`): each mark
// keeps the ground it was drawn for in light and dark. The marks are bundled (`generated/service-marks.json`), never fetched.
// A service this version hasn't heard of shows its first letter. The tile says nothing to a screen reader: the row or the
// header around it speaks the service's name (`sandboxSpoken`).
import { LinearGradient } from "expo-linear-gradient";
import { View } from "react-native";
import { SvgAst } from "react-native-svg";
import { sandboxServiceName } from "../../../../packages/kybern-client/src/sandboxes";
import marks from "../generated/service-marks.json";
import { markAst } from "./ProviderMark";
import { serviceTileLook } from "./serviceTileLook";
import { Text } from "./Text";
import { useTheme } from "./theme";

export function ServiceTile({ service, size = 16 }: { service: string; size?: number }) {
  const { colors } = useTheme();
  const look = serviceTileLook(service, size);
  const shape = { width: size, height: size, borderRadius: look.radius, borderCurve: "continuous", alignItems: "center", justifyContent: "center", flexShrink: 0 } as const;
  if (!look.mark)
    return (
      <View accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={{ ...shape, backgroundColor: colors.raised }}>
        <Text allowFontScaling={false} style={{ fontSize: Math.round(size * 0.6), lineHeight: size, fontWeight: "600", color: colors.secondary }}>
          {sandboxServiceName(service).slice(0, 1).toUpperCase()}
        </Text>
      </View>
    );
  const { top, bottom, border } = look.mark;
  const ast = markAst((marks as Record<string, string>)[service]!);
  return (
    <LinearGradient accessible={false} colors={[top, bottom]} style={{ ...shape, borderWidth: 1, borderColor: border, overflow: "hidden" }}>
      <SvgAst ast={ast} override={{ width: look.glyph, height: look.glyph, accessible: false }} />
    </LinearGradient>
  );
}
