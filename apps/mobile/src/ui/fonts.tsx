// Loads Android's Inter before the first frame. The splash screen stays up
// until the faces are ready, so text never flashes in Roboto first. iOS draws
// the system font and renders at once. Family names: `fontFamily.ts`.
import { useFonts } from "expo-font";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, type PropsWithChildren } from "react";
import { Platform } from "react-native";

const ANDROID = Platform.OS === "android";

if (ANDROID) void SplashScreen.preventAutoHideAsync().catch(() => {});

// Platform.OS is inlined in release bundles, so the iOS bundle drops these
// requires and ships none of the files. Subpath imports keep the other 13
// Inter faces (italics, thin, black) out of the bundle.
const faces = ANDROID
  ? {
      Inter_400Regular: require("@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf"),
      Inter_500Medium: require("@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf"),
      Inter_600SemiBold: require("@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf"),
      Inter_700Bold: require("@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf"),
      "InterDisplay-Light": require("../../assets/fonts/InterDisplay-Light.ttf"),
      "InterDisplay-Medium": require("../../assets/fonts/InterDisplay-Medium.ttf"),
      "InterDisplay-SemiBold": require("../../assets/fonts/InterDisplay-SemiBold.ttf"),
      "InterDisplay-Bold": require("../../assets/fonts/InterDisplay-Bold.ttf"),
    }
  : null;

function AndroidFonts({ children }: PropsWithChildren) {
  const [loaded, error] = useFonts(faces!);
  const ready = loaded || !!error;
  useEffect(() => {
    if (ready) void SplashScreen.hideAsync().catch(() => {});
  }, [ready]);
  // A face that fails to load falls back to the system font rather than holding the app.
  return ready ? children : null;
}

/** Wrap the app once, above the theme: renders children when Android's fonts are ready. */
export function FontGate({ children }: PropsWithChildren) {
  return ANDROID ? <AndroidFonts>{children}</AndroidFonts> : children;
}
