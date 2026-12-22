import { useState } from "react";
import { Linking, Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";

/**
 * Kybern mobile 0.3.0 has native code of its own (it runs the interactive blocks agents write), so 0.2.x installs can't
 * take it as an update. This card, delivered to them as their last update, points to the new APK. The link is a rolling GitHub release asset.
 */
const APK_URL = "https://github.com/Tresnanda/kybern/releases/download/mobile-android/kybern.apk";

export function InstallNewApp() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(Platform.OS === "android");
  if (!open) return null;
  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        justifyContent: "flex-end",
      }}
    >
      <Pressable
        accessibilityLabel="Later"
        onPress={() => setOpen(false)}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.scrim }}
      />
      <View
        accessibilityViewIsModal
        style={{
          margin: space.sm,
          marginBottom: Math.max(insets.bottom, space.sm),
          padding: space.xl,
          gap: space.sm,
          borderRadius: radius.xl,
          backgroundColor: colors.surface,
        }}
      >
        <T variant="title" accessibilityRole="header">
          Install the new Kybern
        </T>
        <T variant="body" tone="secondary">
          Agents now answer with tables, charts and choices you can tap, and this version can't show them. Your paired
          computers carry over.
        </T>
        <View style={{ gap: space.sm, marginTop: space.md }}>
          <Button role="prominent" onPress={() => void Linking.openURL(APK_URL)}>
            Download the new app
          </Button>
          <Button role="plain" onPress={() => setOpen(false)}>
            Later
          </Button>
        </View>
      </View>
    </View>
  );
}
