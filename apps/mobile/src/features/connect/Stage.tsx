// The page for getting a computer: the waves, one headline in the sky, what it is about in a window on them, and the
// buttons on the dark ground. The sign-in page in the browser shows a phone with the same window on the same waves.
import { NavigationBar } from "expo-navigation-bar";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, type ReactNode } from "react";
import { Image, ScrollView, useWindowDimensions, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ProblemModel } from "../../state/problems";
import { Busy } from "../../ui/Busy";
import { Details } from "../../ui/Problem";
import { Icon, T, type IconName } from "../../ui/primitives";
import { NightTheme, radius, space, useTheme } from "../../ui/theme";

const WAVES = { day: require("../../../assets/connect/waves-day.jpg"), night: require("../../../assets/connect/waves-night.jpg") };

export function Stage({ title, body, detail, window, children }: {
  title?: string;
  /** One sentence, where the headline alone can't say what to do. */
  body?: string;
  /** A problem's technical text, behind Show details. */
  detail?: string;
  window?: ReactNode;
  children?: ReactNode;
}) {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  // The system's buttons stand on the dark ground, and only while this page is the one in front.
  const [inFront, setInFront] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setInFront(true);
      return () => setInFront(false);
    }, []),
  );
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {inFront ? <NavigationBar style="light" /> : null}
      <ScrollView bounces={false} contentContainerStyle={{ flexGrow: 1 }}>
        {/* As tall as the content: with large text the sky still ends where the headline does. */}
        <Image
          source={dark ? WAVES.night : WAVES.day}
          resizeMode={width > height ? "cover" : "stretch"}
          fadeDuration={0}
          accessible={false}
          style={{ position: "absolute", width: "100%", height: "100%" }}
        />
        <View style={{ flexGrow: 1, width: "100%", maxWidth: 440, alignSelf: "center", paddingHorizontal: space.xl, paddingTop: insets.top + space["2xl"], paddingBottom: insets.bottom + space.lg }}>
          {title ? (
            <Animated.View key={title} entering={FadeIn.duration(200)} accessibilityLiveRegion="polite" style={{ gap: space.sm }}>
              <T variant="largeTitle" accessibilityRole="header" textBreakStrategy="balanced">
                {title}
              </T>
              {body ? <T tone="secondary">{body}</T> : null}
              {detail ? <Details text={detail} /> : null}
            </Animated.View>
          ) : null}
          <View style={{ flexGrow: 1, minHeight: window ? 148 : space["3xl"], alignItems: "center", justifyContent: "center" }}>{window}</View>
          <NightTheme>
            <View style={{ gap: space.md }}>{children}</View>
          </NightTheme>
        </View>
      </ScrollView>
    </View>
  );
}

/** What the page is about, in a window on the waves. */
function Window({ children, label }: { children: ReactNode; label?: string }) {
  const { colors } = useTheme();
  return (
    <Animated.View
      entering={FadeIn.duration(200)}
      accessible={!!label}
      accessibilityLabel={label}
      style={{
        minWidth: 76,
        minHeight: 76,
        paddingHorizontal: 24,
        paddingVertical: 20,
        borderRadius: radius.lg,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: colors.surface,
        boxShadow: "0 12px 32px -8px rgba(0,0,0,0.35)",
      }}
    >
      {children}
    </Animated.View>
  );
}
/** A code to compare, read out sign by sign. */
export const CodeWindow = ({ code }: { code: string }) => (
  <Window label={`Code ${[...code.replace(/\W/g, "")].join(" ")}`}>
    <T variant="title" numberOfLines={1} adjustsFontSizeToFit style={{ letterSpacing: 1, fontVariant: ["tabular-nums"] }}>
      {code}
    </T>
  </Window>
);
export function IconWindow({ icon }: { icon: IconName }) {
  const { colors } = useTheme();
  return (
    <Window>
      <Icon name={icon} size={34} color={colors.ink} />
    </Window>
  );
}
export const BusyWindow = ({ children, label }: { children: ReactNode; label: string }) => <Window label={label}>{children}</Window>;

/** The browser came back, and the sign-in is being finished. */
export const ReturnStage = ({ title }: { title?: string }) => <Stage title={title} window={<BusyWindow label="Signing in"><Busy /></BusyWindow>} />;

/** A problem that keeps the phone from getting anywhere, in the page's own places. */
export const ProblemStage = ({ problem, children }: { problem: ProblemModel; children?: ReactNode }) => (
  <Stage title={problem.title} body={problem.body} detail={problem.detail} window={<IconWindow icon={problem.icon} />}>
    {children}
  </Stage>
);
