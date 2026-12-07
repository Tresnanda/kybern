// Android pushes that move like iOS: the new page slides in from the right over
// the old one, which drifts 30 % left under a light veil; an edge swipe drags
// the page back under the finger and the release velocity decides. Built on
// react-native-screen-transitions' native-stack adapter: a page that opts in
// (`pushOptions`) becomes a transparent native modal and the library animates
// it in JS on the UI thread. Everything else, the sheets above all, stays a
// plain native-stack screen with its own presentation. iOS keeps the native
// push and never uses this file.
import { Stack } from "expo-router";
import { type ComponentProps, useCallback } from "react";
import { View } from "react-native";
import { withScreenTransitions } from "react-native-screen-transitions";
import type {
  ScreenStyleInterpolator,
  TransitionSpec,
} from "react-native-screen-transitions";
import {
  AndroidHeader,
  androidScreenLayout,
} from "../ui/AndroidNavigation";
import { useTheme } from "../ui/theme";
import { FADE } from "../components/liquid/motion";
import { type PageMeta, type PageState, pagePose } from "./pushFrame";
import { PageSettledProvider } from "./PageSettled";

const TransitionStack = withScreenTransitions({
  Navigator: Stack,
  Screen: Stack.Screen,
  Group: Stack.Protected,
}).Navigator as typeof Stack;

type StackProps = ComponentProps<typeof Stack>;
type ScreenOptionsArgs = {
  route: { key: string };
  navigation: { getState: () => { index: number; routes: { key: string }[] } | undefined };
};

// Declared before the interpolators that call it, and keep it that way: the
// worklets Babel plugin turns a worklet function declaration into a `const`, so
// it is no longer hoisted, and a worklet captures what it calls when it is
// created. Below its callers it was captured as `undefined`, every interpolator
// call threw, the library swallowed that ("screenStyleInterpolator must be a
// worklet") and no page moved at all.
function poseStyles(frame: ReturnType<typeof pagePose>) {
  "worklet";
  return {
    content: { style: { opacity: frame.opacity, transform: [{ translateX: frame.x }] } },
    backdrop: { style: { backgroundColor: "#000", opacity: frame.dim } },
  };
}

/**
 * One interpolator for every route in the stack, Home and the sheets included.
 * It runs for the page itself and, while a push sits on top, for the page
 * under it (`next` is that push). Every route needs its own: the library only
 * styles a page without one through the page above it, and when that page
 * leaves without a settled close (a system back, `dismissTo`, a replace) the
 * page under it keeps the last covered pose, 30 % to the left.
 */
const pageMotion: ScreenStyleInterpolator = ({ current, next, layouts }) => {
  "worklet";
  return poseStyles(pagePose(layouts.screen.width, current as PageState, next as PageState | undefined, false));
};

/** The same for the route on top of the stack: nothing is pushed over it. */
const topPageMotion: ScreenStyleInterpolator = ({ current, next, layouts }) => {
  "worklet";
  return poseStyles(pagePose(layouts.screen.width, current as PageState, next as PageState | undefined, true));
};

function isTopRoute({ route, navigation }: ScreenOptionsArgs) {
  const state = navigation.getState();
  return !!state && state.routes[state.index]?.key === route.key;
}

/**
 * expo-router's native `Stack` with the adapter's layouts around it. Each
 * route's interpolator follows focus: the top route gets `topPageMotion`, so
 * whenever a page gains focus its interpolator changes, the library recomputes
 * it, and the page is written back to rest even if the page that covered it
 * vanished without a word.
 */
function AndroidStackNavigator({ screenOptions, ...props }: StackProps) {
  const options = useCallback(
    (args: ScreenOptionsArgs) => {
      const base =
        typeof screenOptions === "function"
          ? (screenOptions as (a: ScreenOptionsArgs) => object)(args)
          : screenOptions;
      return {
        ...base,
        screenStyleInterpolator: isTopRoute(args) ? topPageMotion : pageMotion,
      };
    },
    [screenOptions],
  );
  return <TransitionStack {...props} screenOptions={options as StackProps["screenOptions"]} />;
}

export const AndroidStack = Object.assign(AndroidStackNavigator, {
  Screen: Stack.Screen,
  Protected: Stack.Protected,
}) as unknown as typeof Stack;

/**
 * A push without a finger: critically damped, so the page lands without
 * wobble. Back uses the same spring. After an edge swipe the library starts
 * this spring at the finger's release velocity, so a flick carries on at its
 * own speed and a slow release settles gently; a cancelled swipe (`expand`)
 * returns home on it without overshooting the edge.
 */
const PAGE = { duration: 380, dampingRatio: 1 };
/** A swipe from the left edge, starting outside the system back-gesture strip. */
const EDGE = 64;

const PUSH_SPEC: TransitionSpec = { open: PAGE, close: PAGE, expand: PAGE };

/**
 * Options that turn a route into an Android push page. `fadeIn` (ms)
 * cross-fades the arrival; `instant` shows the page in place (a
 * `router.replace` that swaps one thread route for another). Back slides in
 * both cases.
 */
export function pushOptions({
  reduced,
  fadeIn,
  instant = false,
}: {
  reduced: boolean;
  fadeIn?: number;
  instant?: boolean;
}) {
  const meta: PageMeta = {
    push: true,
    instant,
    fadeIn: !instant && fadeIn != null,
    reduced,
  };
  const transitionSpec: TransitionSpec = reduced
    ? { open: FADE, close: FADE, expand: FADE }
    : instant
      ? { ...PUSH_SPEC, open: { duration: 0 } }
      : fadeIn != null
        ? { ...PUSH_SPEC, open: { ...FADE, duration: fadeIn } }
        : PUSH_SPEC;
  return {
    enableTransitions: true,
    gestureEnabled: true,
    gestureDirection: [{ gesture: "horizontal" as const, area: EDGE }],
    // The interpolator comes from `AndroidStack`'s screen options, by focus.
    transitionSpec,
    meta,
    // The page paints itself inside the moving layer (`androidPushLayout`); the
    // native container under it stays clear so the page below shows through.
    contentStyle: { backgroundColor: "transparent" },
  };
}

/** Pages without their own chrome (`PageChrome`) that need the stack's header row. */
export const withHeader = { kybernHeader: true } as const;

type LayoutProps = Parameters<typeof androidScreenLayout>[0];

/**
 * The Android screen layout. A push page draws its background (and, for
 * `withHeader` routes, the header) inside the layer that slides, because the
 * adapter hides the native header and the native container stays put.
 */
export function androidPushLayout(props: LayoutProps) {
  const options = props.options as LayoutProps["options"] & {
    enableTransitions?: boolean;
    kybernHeader?: boolean;
  };
  if (!options.enableTransitions) return androidScreenLayout(props);
  return androidScreenLayout({
    ...props,
    children: (
      <PushPage {...props} header={!!options.kybernHeader}>
        {props.children}
      </PushPage>
    ),
  });
}

function PushPage({
  header,
  children,
  ...props
}: LayoutProps & { header: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {header ? (
        <AndroidHeader
          options={props.options}
          navigation={props.navigation}
          route={props.route}
        />
      ) : null}
      <View style={{ flex: 1 }}>
        {/* Tells the page when its slide has landed (`usePageSettled`), so it can defer work past the first frame. */}
        <PageSettledProvider>{children}</PageSettledProvider>
      </View>
    </View>
  );
}
