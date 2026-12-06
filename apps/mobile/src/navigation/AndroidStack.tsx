// Android pushes that move like iOS: the new page slides in from the right over
// the old one, which drifts 30 % left under a light veil; an edge swipe drags
// the page back under the finger and the release velocity decides. Built on
// react-native-screen-transitions' native-stack adapter: a page that opts in
// (`pushOptions`) becomes a transparent native modal and the library animates
// it in JS on the UI thread. Everything else, the sheets above all, stays a
// plain native-stack screen with its own presentation. iOS keeps the native
// push and never uses this file.
import { Stack } from "expo-router";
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
import { pushFrame } from "./pushFrame";

/** expo-router's native `Stack` with the adapter's layouts around it. */
export const AndroidStack = withScreenTransitions({
  Navigator: Stack,
  Screen: Stack.Screen,
  Group: Stack.Protected,
}).Navigator as typeof Stack;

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

type Meta = {
  /** A push: the page under this one drifts left and dims while it moves. */
  push?: boolean;
  /** Shown in place on arrival (a `router.replace` between thread routes). */
  instant?: boolean;
  /** Fades in on arrival (the composer's message already flew there); back still slides. */
  fadeIn?: boolean;
  /** Reduce Motion / Remove animations: every move is a cross-fade. */
  reduced?: boolean;
};

/**
 * One interpolator for every push page. It runs for the page itself and, while
 * a push sits on top, for the page under it (`next` is that push). A sheet on
 * top has no `push` meta, so the page under a sheet never moves.
 */
const pageMotion: ScreenStyleInterpolator = ({ current, next, layouts }) => {
  "worklet";
  const own = current.meta as Meta | undefined;
  const above = next?.meta as Meta | undefined;
  const entering = current.entering === 1;
  if (own?.reduced || (own?.fadeIn && entering)) {
    const frame = pushFrame(0, current.progress, 0, true);
    return {
      content: { style: { opacity: frame.opacity, transform: [{ translateX: 0 }] } },
      backdrop: { style: { backgroundColor: "#000", opacity: 0 } },
    };
  }
  const progress = own?.instant && entering ? 1 : current.progress;
  let covered = 0;
  if (next && above?.push && !above.reduced) {
    const arriving = next.entering === 1;
    covered =
      above.instant && arriving ? 1 : above.fadeIn && arriving ? 0 : next.progress;
  }
  const frame = pushFrame(layouts.screen.width, progress, covered, false);
  return {
    content: { style: { opacity: 1, transform: [{ translateX: frame.x }] } },
    backdrop: { style: { backgroundColor: "#000", opacity: frame.dim } },
  };
};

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
  const meta: Meta = {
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
    screenStyleInterpolator: pageMotion,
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
      <View style={{ flex: 1 }}>{children}</View>
    </View>
  );
}
