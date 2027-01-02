// One camera for both codes a computer shows: a Kybern Connect link, and a pairing invitation.
import { Camera, CameraView, useCameraPermissions } from "expo-camera";
import * as DocumentPicker from "expo-document-picker";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Linking, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { handConnectLink } from "../src/state/connectAccount";
import { parsePairingInvitation } from "../src/state/protocol";
import { errorText } from "../src/state/runtime";
import { haptics } from "../src/ui/haptics";
import { Button, ErrorBanner, T } from "../src/ui/primitives";
import { radius, space, useTheme } from "../src/ui/theme";

export default function ScanPairing() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const handled = useRef(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      handled.current = false;
      return () => setFocused(false);
    }, []),
  );
  function accept(values: string[]) {
    if (handled.current) return;
    const connect = values.some((value) => handConnectLink(value, "scanned"));
    const invitation = connect ? undefined : values.find((value) => parsePairingInvitation(value));
    if (!connect && !invitation) {
      setError("This isn’t a Kybern code. Scan the one on your computer.");
      return;
    }
    handled.current = true;
    haptics.success();
    if (connect) router.replace("/c");
    else router.replace({ pathname: "/connect", params: { invitation } });
  }
  async function scanImage() {
    setError("");
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: "image/*", copyToCacheDirectory: true });
      if (result.canceled) return;
      setBusy(true);
      const codes = await Camera.scanFromURLAsync(result.assets[0].uri, ["qr"]);
      if (codes.length) accept(codes.map((code) => code.data));
      else setError("No code found. Choose an image that shows the whole code.");
    } catch (e) {
      // Android reads codes in images with Google Play services, which some phones don't have.
      setError(/play services|mlkit/i.test(String((e as Error)?.message)) ? "This phone can’t read codes from images. Use the camera instead." : errorText(e, "read that image"));
    } finally {
      setBusy(false);
    }
  }
  const blocked = permission?.canAskAgain === false;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{ flexGrow: 1, padding: space.xl, paddingTop: 0, paddingBottom: insets.bottom + space.lg, width: "100%", maxWidth: 440, alignSelf: "center" }}
    >
      <T variant="title" accessibilityRole="header">
        Scan the code on your computer
      </T>
      <T tone="secondary" style={{ marginTop: space.sm }}>
        Choose Add phone in Kybern’s Settings there.
      </T>
      <ErrorBanner error={error} />
      {/* The finder takes the room that is left, so the page needs no scrolling on a small phone. */}
      <View style={{ flexGrow: 1, minHeight: 240, marginVertical: space.lg, borderRadius: radius.xl, overflow: "hidden", backgroundColor: colors.raised, alignItems: "center", justifyContent: "center" }}>
        {permission?.granted && focused ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={(result) => accept([result.data])}
          />
        ) : permission && !permission.granted ? (
          <Button role="prominent" icon="camera" onPress={() => void (blocked ? Linking.openSettings() : requestPermission())}>
            {blocked ? "Open camera settings" : "Allow camera"}
          </Button>
        ) : null}
      </View>
      <Button icon="photo" busy={busy} onPress={() => void scanImage()}>
        Choose image
      </Button>
    </ScrollView>
  );
}
