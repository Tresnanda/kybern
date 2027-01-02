import { DarkTheme, DefaultTheme, Stack, ThemeProvider as NavigationTheme } from "expo-router";
import { NavigationBar } from "expo-navigation-bar";
import * as SystemUI from "expo-system-ui";
import { Platform, useWindowDimensions, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, type ReactNode } from "react";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { replyPlainText } from "../src/kui/plainText";
import { setRowPlainText } from "../src/state/rowFacts";
import { boot } from "../src/state/runtime";
import { startAppUpdates } from "../src/state/useAppUpdates";
import {
  hydrateLayout,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SPLIT_MIN_WIDTH,
  useLayout,
} from "../src/state/layout";
import { PANE } from "../src/components/liquid/motion";
import { Sidebar } from "../src/features/Sidebar";
import { ThemeProvider, useTheme } from "../src/ui/theme";

import { AndroidHeader } from "../src/ui/AndroidNavigation";
import {
  AndroidStack,
  androidPushLayout,
  pushOptions,
  withHeader,
} from "../src/navigation/AndroidStack";
import { SendTransitionProvider } from "../src/components/liquid/SendTransition";
import { DialogHost } from "../src/ui/Alert";
import { FontGate } from "../src/ui/fonts";
import { sheetOptions } from "../src/ui/Sheet";
import { ToastHost } from "../src/ui/Toast";
import { ConnectRequests } from "../src/features/connect/ConnectCards";
import { PreviewRequests } from "../src/features/Preview";

// A sheet opened from a deep link still needs a destination to dismiss to.
export const unstable_settings = { anchor: "index" };

// The split shell. To keep the sidebar collapse/reveal buttery, the detail is a
// FIXED-width layer that only ever slides (a transform) — never resizes — so the
// heavy conversation never re-runs Yoga mid-animation. The sidebar is an
// absolute layer that slides in from the left over the (empty) detail margin, and
// a drag handle on the seam resizes it. Below the split width, children render
// full-screen exactly as the phone stack does.
function Shell({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const { regular, sidebarOpen, sidebarWidth, setSidebarWidth } = useLayout();
  const { width: screenWidth } = useWindowDimensions();
  // In the phone stack the detail fills the screen; in the split it leaves room
  // for the rail. Either way the detail keeps the same tree slot, so the native
  // navigator never remounts when a window crosses the split width.
  const detailWidth = regular
    ? Math.max(360, screenWidth - sidebarWidth)
    : screenWidth;

  const split = useSharedValue(regular ? 1 : 0);
  const open = useSharedValue(regular && sidebarOpen ? 1 : 0);
  const liveWidth = useSharedValue(sidebarWidth);
  const startWidth = useSharedValue(sidebarWidth);
  useEffect(() => {
    split.value = withSpring(regular ? 1 : 0, PANE);
  }, [regular, split]);
  useEffect(() => {
    open.value = withSpring(regular && sidebarOpen ? 1 : 0, PANE);
  }, [regular, sidebarOpen, open]);
  useEffect(() => {
    liveWidth.value = withSpring(sidebarWidth, PANE);
  }, [sidebarWidth, liveWidth]);

  const sidebarStyle = useAnimatedStyle(() => ({
    width: liveWidth.value,
    transform: [{ translateX: (open.value - 1) * liveWidth.value }],
  }));
  // Compact: detail fills the screen (no shift). Split, closed: centered. Split,
  // open: sits just right of the sidebar.
  const detailStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: split.value * liveWidth.value * (0.5 + 0.5 * open.value) },
    ],
  }));
  const handleStyle = useAnimatedStyle(() => ({
    opacity: open.value,
    transform: [{ translateX: liveWidth.value * open.value }],
  }));

  const resize = Gesture.Pan()
    .activeOffsetX([-8, 8])
    .onStart(() => {
      startWidth.value = liveWidth.value;
    })
    .onUpdate((e) => {
      const raw = startWidth.value + e.translationX;
      // Rubber-band past the clamp so the edge resists instead of walling.
      liveWidth.value =
        raw < SIDEBAR_MIN_WIDTH
          ? SIDEBAR_MIN_WIDTH - (SIDEBAR_MIN_WIDTH - raw) * 0.2
          : raw > SIDEBAR_MAX_WIDTH
            ? SIDEBAR_MAX_WIDTH + (raw - SIDEBAR_MAX_WIDTH) * 0.2
            : raw;
    })
    .onEnd(() => {
      const w = Math.min(
        SIDEBAR_MAX_WIDTH,
        Math.max(SIDEBAR_MIN_WIDTH, liveWidth.value),
      );
      liveWidth.value = withSpring(w, PANE);
      scheduleOnRN(setSidebarWidth, w);
    });

  return (
    <View
      style={{
        flex: 1,
        overflow: "hidden",
        backgroundColor: colors.background,
      }}
    >
      <Animated.View
        style={[
          {
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            width: detailWidth,
            backgroundColor: colors.background,
          },
          detailStyle,
        ]}
      >
        {children}
      </Animated.View>
      {regular && (
        <>
          <Animated.View
            style={[
              {
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                backgroundColor: colors.background,
                borderRightWidth: 0.5,
                borderColor: colors.line,
              },
              sidebarStyle,
            ]}
          >
            <Sidebar />
          </Animated.View>
          <GestureDetector gesture={resize}>
            <Animated.View
              pointerEvents={sidebarOpen ? "auto" : "none"}
              style={[
                { position: "absolute", top: 0, bottom: 0, left: -12, width: 24 },
                handleStyle,
              ]}
            >
              <View
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    width: 4,
                    height: 46,
                    borderRadius: 2,
                    backgroundColor: colors.line,
                  }}
                />
              </View>
            </Animated.View>
          </GestureDetector>
        </>
      )}
    </View>
  );
}

const ANDROID = Platform.OS === "android";
// Android pages push through react-native-screen-transitions (`AndroidStack`);
// iOS keeps the native stack and its own push and edge swipe.
const RootStack = ANDROID ? AndroidStack : Stack;

function Navigation() {
  const { colors, dark } = useTheme();
  const reduced = useReducedMotion();
  // A page (not a sheet): on Android it slides in from the right, the page
  // under it drifts left under a veil, and an edge swipe takes it back.
  const push = useMemo(() => pushOptions({ reduced }), [reduced]);
  const page = <T extends object>(options: T, extra?: object): T =>
    ANDROID ? ({ ...options, ...push, ...extra } as T) : options;
  const { width } = useWindowDimensions();
  // On tablet iOS centers a form sheet; a full-height detent fills the screen so
  // it reads as grounded rather than a card floating in the middle.
  const sheet = sheetOptions({
    detents: width >= SPLIT_MIN_WIDTH ? [1] : [0.75, 1],
  });
  // A short sheet (the composer's permissions, usage, a rename, the network check): as tall as its content (`FitSheet`).
  const smallSheet = sheetOptions({ detents: "fitToContents" });
  // A thread's pull request: opens at half height (its header, status and actions) and grows to full.
  const prSheet = sheetOptions({ detents: width >= SPLIT_MIN_WIDTH ? [1] : [0.5, 1] });
  useEffect(() => {
    setRowPlainText(replyPlainText);
    void boot();
    hydrateLayout();
    return startAppUpdates();
  }, []);
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.background);
  }, [colors.background]);
  // The native stack sets each header's interface style from the navigation
  // theme's `dark`, not the app's: without this, iOS 26 drew the bar items'
  // glass (back, "…", Done) light in dark mode.
  const navigationTheme = useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme;
    return {
      ...base,
      colors: {
        ...base.colors,
        primary: colors.ink,
        background: colors.background,
        card: colors.background,
        text: colors.ink,
        border: colors.line,
      },
    };
  }, [dark, colors]);
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <StatusBar style={dark ? "light" : "dark"} />
      <NavigationBar style={dark ? "light" : "dark"} />
      <NavigationTheme value={navigationTheme}>
      <Shell>
      <RootStack
        screenLayout={ANDROID ? androidPushLayout : undefined}
        screenOptions={{
          headerShadowVisible: false,
          header:
            Platform.OS === "android"
              ? (props) => <AndroidHeader {...props} />
              : undefined,
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.ink,
          headerTitleStyle: { fontSize: 17, fontWeight: "500" },
          contentStyle: { backgroundColor: colors.background },
          headerBackButtonDisplayMode: "minimal",
          // iOS keeps its native push. Android pages opt into `page(...)` (JS-driven
          // push and edge swipe); this native fallback only covers a route that doesn't.
          // Sheets set their own presentation (`sheetOptions`). Reduce Motion: a fade.
          animation: reduced ? "fade" : ANDROID ? "ios_from_right" : "default",
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen
          name="library"
          options={page({ title: "Threads", headerLargeTitleEnabled: true })}
        />
        <Stack.Screen
          name="thread/[id]"
          options={({ route }) => {
            const params = route.params as { created?: string; swap?: string } | undefined;
            // A new thread taking its daemon id replaces its own route (`swap`): it is
            // already on screen, so it appears in place instead of pushing again.
            const swap = params?.swap === "1";
            // The composer-to-message flight already supplies this transition:
            // the bubble lands where the thread draws it, so a short cross-fade
            // swaps only the chrome around it instead of a hard cut.
            const created = params?.created === "1";
            const base = { title: "", headerShown: false };
            if (ANDROID)
              return page(base, pushOptions({ reduced, instant: swap, fadeIn: created ? 180 : undefined }));
            return {
              ...base,
              ...(swap
                ? { animation: "none" as const }
                : created
                  ? { animation: "fade" as const, animationDuration: 180 }
                  : {}),
            };
          }}
        />
        <Stack.Screen
          name="connect"
          options={{
            title: "",
            ...(Platform.OS === "android" ? sheet : { presentation: "modal" as const }),
          }}
        />
        <Stack.Screen
          name="configure"
          options={{
            title: "Thread setup",
            ...sheet,
          }}
        />
        <Stack.Screen name="tasks" options={page({ title: "Agents & processes" })} />
        <Stack.Screen name="agents" options={{ title: "Agents & processes", ...sheet }} />
        <Stack.Screen name="queued" options={{ title: "Queued messages", ...sheet }} />
        <Stack.Screen name="handoff" options={{ title: "Handoff", ...sheet }} />
        <Stack.Screen
          name="thread-picker"
          options={{
            title: "Reference conversation",
            ...sheet,
          }}
        />
        <Stack.Screen name="file" options={page({ title: "File" })} />
        <Stack.Screen name="workspace" options={page({ title: "Workspace" })} />
        <Stack.Screen name="pulls" options={page({ title: "Pull requests", headerLargeTitleEnabled: true })} />
        <Stack.Screen name="pull" options={page({ title: "" })} />
        <Stack.Screen name="pull-review" options={{ title: "Review", ...sheet }} />
        <Stack.Screen name="pull-send" options={{ title: "Send to agent", ...sheet }} />
        <Stack.Screen name="pr-sheet" options={{ title: "Pull request", ...prSheet }} />
        <Stack.Screen name="preview" options={page({ title: "Preview" }, withHeader)} />
        <Stack.Screen
          name="integrations"
          options={page({ title: "Tools" })}
        />
        <Stack.Screen name="artifact" options={page({ title: "Artifact" }, withHeader)} />
        <Stack.Screen name="visual" options={{ title: "Visual", presentation: "fullScreenModal" }} />
        <Stack.Screen name="sign-in" options={page({ headerShown: false })} />
        <Stack.Screen name="c" options={page({ headerShown: false })} />
        {/* The browser hands over to it, and under it is often the page that waits for the browser: it stands there at once. */}
        <Stack.Screen name="back" options={ANDROID ? page({ headerShown: false }, pushOptions({ reduced, instant: true })) : { headerShown: false, animation: "none" }} />
        <Stack.Screen name="connect-device" options={{ title: "Device", ...smallSheet }} />
        <Stack.Screen name="scan-pairing" options={page({ title: "" }, withHeader)} />
        <Stack.Screen
          name="project-picker"
          options={{
            title: "Choose project",
            ...sheet,
          }}
        />
        <Stack.Screen name="add-project" options={page({ title: "Add project" })} />
        <Stack.Screen
          name="capabilities"
          options={{
            title: "Add to message",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="composer-options"
          options={{
            ...sheet,
          }}
        />
        <Stack.Screen name="composer-permissions" options={{ title: "Permissions", ...smallSheet }} />
        <Stack.Screen name="composer-usage" options={{ title: "Usage", ...smallSheet }} />
        <Stack.Screen name="thread-details" options={{ title: "Thread details", ...smallSheet }} />
        <Stack.Screen name="settings-detail" options={page({ title: "Settings" })} />
        <Stack.Screen name="settings" options={page({ title: "Settings" })} />
        <Stack.Screen name="machines" options={page({ title: "Machines" })} />
        <Stack.Screen name="machine/[id]" options={page({ title: "Machine" })} />
        <Stack.Screen name="machine-rename" options={{ title: "Rename machine", ...smallSheet }} />
        <Stack.Screen name="network-check" options={{ title: "Check the network", ...smallSheet }} />
        <Stack.Screen name="fork-machine" options={{ title: "Fork to another machine", ...sheet }} />
        <Stack.Screen name="setup-project" options={{ title: "Set up project", ...sheet }} />
        <Stack.Screen name="settings-agent" options={page({ title: "Agent" })} />
        <Stack.Screen name="settings-role" options={{ title: "Model", ...sheet }} />
        <Stack.Screen name="computer-note" options={page({ title: "App note" }, withHeader)} />
        <Stack.Screen name="computer-live" options={page({ title: "Live view" }, withHeader)} />
        <Stack.Screen name="app-updates" options={page({ title: "App updates" })} />
        <Stack.Screen name="schedules" options={page({ title: "Schedules" })} />
        <Stack.Screen name="schedule" options={page({ title: "Schedule" })} />
        <Stack.Screen name="schedule-agent" options={{ title: "Agent", ...sheet }} />
        <Stack.Screen name="schedule-time" options={{ title: "Time", ...smallSheet }} />
        <Stack.Screen name="projects" options={page({ title: "Projects" })} />
        <Stack.Screen name="project" options={page({ title: "Project" })} />
        <Stack.Screen name="spaces" options={page({ title: "Spaces" })} />
        <Stack.Screen name="space-edit" options={{ title: "New space", ...sheet }} />
        <Stack.Screen
          name="notes"
          options={page({ title: "Notes", headerLargeTitleEnabled: true })}
        />
        <Stack.Screen name="note" options={page({ title: "" })} />
        <Stack.Screen
          name="todo"
          options={page({ title: "Tasks", headerLargeTitleEnabled: true })}
        />
        <Stack.Screen name="todo-item" options={page({ title: "" })} />
        <Stack.Screen
          name="todo-send"
          options={{
            title: "Send to agent",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="project-space"
          options={{
            title: "Project",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="coordinator-model"
          options={{
            title: "Model",
            ...sheet,
          }}
        />
        <Stack.Screen
          name="note-move"
          options={{
            title: "Move note",
            ...sheet,
          }}
        />
        <Stack.Screen name="activity" options={page({ title: "Activity" })} />
        <Stack.Screen name="sessions" options={page({ title: "Resume a session" })} />
        <Stack.Screen name="pair" options={page({ headerShown: false })} />
        <Stack.Screen name="dev-kit" options={page({ title: "Design kit" }, withHeader)} />
        <Stack.Screen name="dev-ui" options={page({ title: "Kybern UI" }, withHeader)} />
        <Stack.Screen name="dev-sheet" options={{ title: "Sheet", ...sheet }} />
      </RootStack>
      </Shell>
      </NavigationTheme>
      <PreviewRequests />
      <ConnectRequests />
      <ToastHost />
      <DialogHost />
    </View>
  );
}
export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <ThemeProvider>
          <SendTransitionProvider>
            <FontGate><Navigation /></FontGate>
          </SendTransitionProvider>
        </ThemeProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
