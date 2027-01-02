import { Stack } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
// Not re-exported publicly; `./build/*` is in the package's exports.
import { PreventRemovalProvider } from "expo-router/build/global-state/removalPrevention";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import {
  ReduceMotion,
  cancelAnimation,
  scrollTo,
  useReducedMotion,
  useSharedValue,
  withSpring,
  type AnimatedRef,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import {
  MorphingBackdrop,
  MorphingSurface,
} from "../components/liquid/MorphingSurface";
import { IconButton, T, Tap } from "./primitives";
import { DonePill } from "./glass/GlassPill";
import { ProgressiveEdge, SHEET_EDGE } from "./glass/ProgressiveEdge";
import { haptics } from "./haptics";
import { useTheme } from "./theme";
import { RECOIL, SHEET, project, rubberBand, withMomentum } from "../components/liquid/motion";
import { boundRemoval, type RemovalAction } from "./sheetRemoval";

type ScreenLayoutProps = Parameters<
  NonNullable<ComponentProps<typeof Stack>["screenLayout"]>
>[0];
type HeaderProps = Pick<
  ScreenLayoutProps,
  "options" | "navigation" | "route"
> & { sheet?: boolean };

function useRouteFocused({
  navigation,
  route,
}: Pick<ScreenLayoutProps, "navigation" | "route">) {
  const subscribe = useCallback(
    (notify: () => void) => navigation.addListener("state", notify),
    [navigation],
  );
  const snapshot = useCallback(() => {
    const state = navigation.getState();
    return state.routes[state.index]?.key === route.key;
  }, [navigation, route.key]);
  return useSyncExternalStore(subscribe, snapshot);
}

/**
 * The Android header, laid out like the iOS one: leading control, a centred
 * 17 pt title, trailing controls (a sheet's glass Done pill). Pages draw on the
 * page colour; a sheet's header sits on the sheet's own surface.
 */
export function AndroidHeader({
  options,
  navigation,
  route,
  sheet = false,
}: HeaderProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const focused = useRouteFocused({ navigation, route });
  const canGoBack = navigation.canGoBack();
  const title =
    typeof options.headerTitle === "string"
      ? options.headerTitle
      : (options.title ?? route.name);
  const itemProps = { tintColor: colors.ink, canGoBack };
  return (
    <View
      importantForAccessibility={focused ? "auto" : "no-hide-descendants"}
      style={{
        paddingTop: sheet ? 0 : insets.top,
        paddingHorizontal: 16,
        backgroundColor: sheet ? "transparent" : colors.background,
      }}
    >
      <View
        style={{
          minHeight: sheet ? 52 : 56,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
          {options.headerLeft ? (
            options.headerLeft(itemProps)
          ) : canGoBack && !sheet ? (
            <IconButton
              name="arrow.left"
              label="Go back"
              onPress={() => navigation.goBack()}
            />
          ) : null}
        </View>
        <View style={{ flexShrink: 1, maxWidth: "62%", paddingVertical: 12, alignItems: "center" }}>
          {typeof options.headerTitle === "function" ? (
            options.headerTitle({ children: title, tintColor: colors.ink })
          ) : title ? (
            <T
              variant="body"
              accessibilityRole="header"
              numberOfLines={1}
              style={{ fontWeight: "500", textAlign: "center" }}
            >
              {title}
            </T>
          ) : null}
        </View>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-end" }}>
          {options.headerRight?.(itemProps)}
          {sheet && !options.headerRight && (
            <DonePill label="Close sheet" onPress={() => navigation.goBack()} />
          )}
        </View>
      </View>
    </View>
  );
}

/**
 * The sheet's grabber, as on iOS: a 32 × 4 bar that also answers a tap (and
 * TalkBack) by growing or shrinking the sheet between its two heights.
 */
function SheetHandle({ expanded, onToggle }: { expanded: boolean; onToggle?: () => void }) {
  const { colors } = useTheme();
  const bar = <View style={{ width: 32, height: 4, borderRadius: 2, backgroundColor: colors.line }} />;
  if (!onToggle)
    return (
      <View accessible={false} style={{ alignItems: "center", paddingTop: 8, paddingBottom: 4 }}>
        {bar}
      </View>
    );
  return (
    <Tap
      label={expanded ? "Make sheet smaller" : "Expand sheet"}
      feedback="none"
      onPress={onToggle}
      hitSlop={{ top: 8, bottom: 8, left: 24, right: 24 }}
      style={{ minHeight: 16, alignSelf: "center", alignItems: "center", paddingTop: 8, paddingBottom: 4, paddingHorizontal: 16 }}
    >
      {bar}
    </Tap>
  );
}

/**
 * Grows the sheet the content sits in to its full height (a search field that
 * took focus). Android's sheet only; iOS's form sheet moves to its large detent
 * itself when the keyboard comes up. A no-op outside a sheet.
 */
const SheetExpand = createContext<() => void>(() => {});
export function useSheetExpand() {
  return useContext(SheetExpand);
}

/**
 * A sheet that fits its content (`sheetAllowedDetents: "fitToContents"`): the
 * content reports its natural height here and the sheet sizes to it, capped at
 * the full height. Outside a fitting Android sheet it does nothing.
 */
const SheetFit = createContext<((height: number) => void) | null>(null);
export function useSheetFit() {
  return useContext(SheetFit);
}

/**
 * A settle without energy behind it: critically damped, so a sheet let go at
 * rest (or a cancelled drag) lands without recoil.
 */
const SETTLE = { duration: 400, dampingRatio: 1, reduceMotion: ReduceMotion.System };
/** Release speed (pt/s) above which the finger carried energy into the settle. */
const ENERGY = 300;
/** How far past the full height a drag can stretch the sheet (rubber band). */
const STRETCH = 48;

/**
 * Dragging the sheet. The grabber and header drag it always; `SheetDragArea` lends
 * the same drag to a content header (the model sheet's title and search), and
 * `SheetScrollArea` to a list, which drags the sheet only when it is at its top:
 * down toward the smaller detent or dismissal, or up to grow a sheet at its
 * smaller detent. Each area builds its own pan from these worklets, since one
 * gesture object can sit on one detector only.
 */
type SheetDragWorklets = {
  enabled: boolean;
  begin: (x: number) => void;
  /** Moves the sheet; false once a list's drag has grown it to full height and the list should scroll instead. */
  update: (translationY: number, scroll: boolean) => boolean;
  end: (velocityY: number) => void;
  cancel: () => void;
  /** At the smaller detent, with a larger one to grow to. */
  canGrow: SharedValue<boolean>;
};
const SheetDrag = createContext<SheetDragWorklets | null>(null);

function useSheetPan(drag: SheetDragWorklets | null, scroll?: { y: SharedValue<number>; ref: AnimatedRef<any> }) {
  const atTop = useSharedValue(true);
  const active = useSharedValue(false);
  return useMemo(() => {
    if (!drag) return null;
    const { enabled, begin, update, end, cancel, canGrow } = drag;
    const scrollY = scroll?.y;
    const scrollRef = scroll?.ref;
    const pan = Gesture.Pan()
      .enabled(enabled)
      .activeOffsetY([-10, 10])
      .failOffsetX([-14, 14])
      .onBegin(() => {
        // Read where the list was when the finger landed: it may scroll a little before the pan activates.
        atTop.set(!scrollY || scrollY.get() <= 0.5);
      })
      .onStart((event) => {
        // A list hands the sheet only a drag that starts at its top: down, or up while the sheet can still grow.
        const take = !scrollY || (atTop.get() && (event.translationY > 0 || canGrow.get()));
        active.set(take);
        if (take) begin(event.absoluteX);
      })
      .onUpdate((event) => {
        if (!active.get()) return;
        const moved = update(event.translationY, !!scrollY);
        // Hold the list at its top while the sheet moves under the finger.
        if (moved && scrollRef && scrollY && scrollY.get() > 0) scrollTo(scrollRef, 0, 0, false);
      })
      .onEnd((event) => {
        if (!active.get()) return;
        active.set(false);
        end(event.velocityY);
      })
      .onFinalize((_event, success) => {
        if (active.get() && !success) cancel();
        active.set(false);
      });
    return pan;
  }, [drag, scroll?.y, scroll?.ref, atTop, active]);
}

/** Lends the sheet's drag to a content header. Outside an Android sheet it renders its children as they are. */
export function SheetDragArea({ children }: { children: ReactNode }) {
  const pan = useSheetPan(useContext(SheetDrag));
  if (!pan) return <>{children}</>;
  return (
    <GestureDetector gesture={pan}>
      <View collapsable={false}>{children}</View>
    </GestureDetector>
  );
}

/**
 * Lets a list drag the sheet from its top. `y` is the list's scroll offset (fed by its scroll handler) and `scrollRef`
 * its animated ref; the child must be that one scroll view. The pan and the list's native scroll recognize together,
 * and the pan pins the list at its top while it moves the sheet.
 */
export function SheetScrollArea({
  y,
  scrollRef,
  children,
}: {
  y: SharedValue<number>;
  scrollRef: AnimatedRef<any>;
  children: ReactNode;
}) {
  const drag = useContext(SheetDrag);
  const pan = useSheetPan(drag, { y, ref: scrollRef });
  const native = useMemo(() => Gesture.Native(), []);
  const together = useMemo(() => (pan ? Gesture.Simultaneous(pan, native) : null), [pan, native]);
  if (!together) return <>{children}</>;
  return <GestureDetector gesture={together}>{children}</GestureDetector>;
}

/**
 * Holds a sheet's route until its exit has played. expo-router keeps the
 * per-route removal guard inside the screen (`SceneView`), below this layout,
 * so `usePreventRemove` called in the layout itself guards the parent route
 * and the sheet vanished on close. This guard runs under a provider bound to
 * the sheet's own route; the screen still owns the route's removal events.
 */
function SheetRemovalGuard({
  prevent,
  onPrevented,
}: {
  prevent: boolean;
  onPrevented: (action: RemovalAction) => void;
}) {
  usePreventRemove(prevent, ({ data }) => onPrevented(data.action));
  return null;
}

export function AndroidSheet({ children, ...props }: ScreenLayoutProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const focused = useRouteFocused(props);
  const [open, setOpen] = useState(true);
  const [allowRemove, setAllowRemove] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { width, height } = useWindowDimensions();
  const reduced = useReducedMotion();
  // `drag` slides the sheet down (toward dismissal); `sheetHeight` is its visible height between detents.
  const drag = useSharedValue(0);
  const sheetHeight = useSharedValue(0);
  const touchBias = useSharedValue(0);
  const dragStart = useSharedValue(0);
  const heightStart = useSharedValue(0);
  const releaseVelocity = useSharedValue(0);
  const canGrow = useSharedValue(false);
  const pending = useRef<
    Parameters<typeof props.navigation.dispatch>[0] | null
  >(null);
  const removalPrevented = useCallback(
    (action: Parameters<typeof props.navigation.dispatch>[0] & RemovalAction) => {
      if (pending.current) return;
      pending.current = boundRemoval(action, props.route.key, props.navigation.getState().key);
      setOpen(false);
    },
    [props.route.key, props.navigation],
  );
  const closed = useCallback(() => setAllowRemove(true), []);
  const expandedNow = useRef(expanded);
  useEffect(() => {
    expandedNow.current = expanded;
  }, [expanded]);
  // A fitting sheet: as tall as its content, never taller than the screen, and no larger detent to grow to.
  const fitting = props.options.sheetAllowedDetents === "fitToContents";
  const expandToFull = useCallback(() => {
    if (!fitting) setExpanded(true);
  }, [fitting]);
  const dismiss = useCallback(
    () => props.navigation.goBack(),
    [props.navigation],
  );
  const hasHeader = !(props.options.title === "" && !props.options.headerRight);
  // The grabber (16) and the header row (52) until they measure themselves.
  const [chromeHeight, setChromeHeight] = useState(hasHeader ? 68 : 16);
  const detents = props.options.sheetAllowedDetents;
  const [available, setAvailable] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const fitFraction =
    available && contentHeight
      ? Math.min(1, (Math.max(0, chromeHeight - SHEET_EDGE) + contentHeight) / available)
      : 0.5;
  const compactHeight = fitting
    ? fitFraction
    : Array.isArray(detents) && typeof detents[0] === "number"
      ? detents[0]
      : 0.9;
  const expandable = !fitting && compactHeight < 1;
  // The two detents in points: the smaller one (or the fitted height) and the full height.
  const low = available * compactHeight;
  const high = expandable ? available : low;
  const target = expanded ? high : low;
  useEffect(() => {
    canGrow.set(expandable && !expanded);
  }, [canGrow, expandable, expanded]);
  // A detent the drag already settled toward: the spring that started at the
  // finger keeps going instead of being replaced by a fresh one.
  const settledByDrag = useRef(false);
  useEffect(() => {
    if (!available) return;
    // A fitting sheet waits for its content's height (a frame or two): sized at a
    // guess first, it opened tall and then shrank to fit.
    if (fitting && !contentHeight) return;
    if (settledByDrag.current) {
      settledByDrag.current = false;
      return;
    }
    sheetHeight.set(sheetHeight.get() === 0 || reduced ? target : withSpring(target, SHEET));
  }, [available, target, reduced, sheetHeight, fitting, contentHeight]);
  const settle = useCallback((next: boolean) => {
    if (next === expandedNow.current) return;
    // A drag up to the full height gives a light tick, as on iOS.
    if (next) haptics.threshold();
    settledByDrag.current = true;
    setExpanded(next);
  }, []);
  // Where a released sheet would come to rest decides (inertia): past about a
  // third of its height below the smaller detent it closes, so a short fast
  // flick commits and a slow drag of the same distance comes back.
  const dismissAt = Math.max(120, low * 0.33);
  const worklets = useMemo<SheetDragWorklets>(
    () => ({
      enabled: open,
      canGrow,
      begin: (x) => {
        "worklet";
        touchBias.set(Math.max(-1, Math.min(1, (x / width) * 2 - 1)));
        cancelAnimation(drag);
        cancelAnimation(sheetHeight);
        releaseVelocity.set(0);
        dragStart.set(drag.get());
        heightStart.set(sheetHeight.get());
      },
      update: (translationY, scroll) => {
        "worklet";
        // How much of the sheet stands above its bottom edge, following the finger.
        const reach = heightStart.get() - dragStart.get() - translationY;
        if (reach > high) {
          // Past the full height: a list hands the rest of the drag back to its scroll; elsewhere it stretches.
          const handOff = scroll && expandable;
          sheetHeight.set(handOff ? high : high + rubberBand(reach - high, STRETCH));
          drag.set(0);
          return !handOff;
        }
        if (reach >= low) {
          sheetHeight.set(reach);
          drag.set(0);
        } else {
          sheetHeight.set(low);
          drag.set(low - reach);
        }
        return true;
      },
      end: (velocityY) => {
        "worklet";
        const reach = sheetHeight.get() - drag.get();
        // Inertia: compare where the flick would land, not where the finger let go.
        const landing = reach - project(0, velocityY);
        if (drag.get() > 8 && low - landing > dismissAt) {
          // Momentum: the close starts at the finger's speed.
          releaseVelocity.set(velocityY);
          if (sheetHeight.get() !== low) sheetHeight.set(withSpring(low, SETTLE));
          scheduleOnRN(dismiss);
          return;
        }
        const full = expandable && Math.abs(landing - high) < Math.abs(landing - low);
        // A settle carries the finger's energy: a fast release recoils a little,
        // a slow one lands without overshoot.
        const spring = Math.abs(velocityY) > ENERGY ? RECOIL : SETTLE;
        sheetHeight.set(withSpring(full ? high : low, withMomentum(spring, -velocityY)));
        drag.set(withSpring(0, withMomentum(spring, velocityY)));
        scheduleOnRN(settle, full);
      },
      cancel: () => {
        "worklet";
        // Back to the detent it left; `canGrow` is false at the full height.
        const full = expandable && !canGrow.get();
        sheetHeight.set(withSpring(full ? high : low, SETTLE));
        drag.set(withSpring(0, SETTLE));
      },
    }),
    [open, canGrow, width, high, low, expandable, dismissAt, touchBias, drag, sheetHeight, releaseVelocity, dragStart, heightStart, dismiss, settle],
  );
  const gesture = useSheetPan(worklets)!;
  useEffect(() => {
    if (allowRemove && pending.current)
      props.navigation.dispatch(pending.current);
  }, [allowRemove, props.navigation]);
  // A sheet over a grouped page names its colour on the header; the sheet's one
  // surface uses it, so header and body never read as two colours.
  const background = (
    StyleSheet.flatten(props.options.headerStyle as StyleProp<ViewStyle>) as ViewStyle | undefined
  )?.backgroundColor as string | undefined;
  return (
    // A closing sheet takes no more touches, so a second tap can't fire a row
    // (or Done) again while it slides away. The route itself still covers the
    // page for that ~200 ms: react-native-screens' Screen is not box-none.
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }} pointerEvents={open ? "auto" : "none"}>
      <PreventRemovalProvider routeKey={props.route.key}>
        <SheetRemovalGuard prevent={!allowRemove} onPrevented={removalPrevented} />
      </PreventRemovalProvider>
      <View
        collapsable={false} // see `AndroidScene`
        importantForAccessibility={focused ? "auto" : "no-hide-descendants"}
        style={{
          flex: 1,
          paddingTop: insets.top + 24,
          paddingHorizontal: 12,
          paddingBottom: Math.max(insets.bottom, 12),
          justifyContent: "flex-end",
        }}
        accessibilityViewIsModal
      >
        <MorphingBackdrop open={open} onPress={dismiss} label="Dismiss sheet" tone="scrim" />
        <View
          pointerEvents="box-none"
          onLayout={(event) => setAvailable(Math.round(event.nativeEvent.layout.height))}
          style={[
            {
              height: "100%",
              width: "100%",
              maxWidth: 760,
              alignSelf: "center",
            },
          ]}
        >
          <MorphingSurface
            open={open}
            onClosed={closed}
            slideFromBottom
            heightFraction={expanded ? 1 : compactHeight}
            height={sheetHeight}
            bottomInset={Math.max(insets.bottom, 12)}
            offset={drag}
            touchBias={touchBias}
            releaseVelocity={releaseVelocity}
            background={background}
            style={{ flex: 1 }}
          >
            {/* The content runs under the header and starts below it at rest; scrolled, it dissolves into the
                sheet's colour under the Done pill instead of being cut by the header's edge. */}
            <View style={{ flex: 1, paddingTop: Math.max(0, chromeHeight - (hasHeader ? SHEET_EDGE : 0)) }}>
              <SheetFit.Provider value={fitting ? setContentHeight : null}>
                <SheetExpand.Provider value={expandToFull}>
                  <SheetDrag.Provider value={worklets}>{children}</SheetDrag.Provider>
                </SheetExpand.Provider>
              </SheetFit.Provider>
            </View>
            {hasHeader && (
              <ProgressiveEdge
                edge="top"
                height={chromeHeight}
                solid={chromeHeight - SHEET_EDGE}
                color={background ?? colors.surface}
                blur={false}
              />
            )}
            <GestureDetector gesture={gesture}>
              <View
                collapsable={false}
                onLayout={(event) => setChromeHeight(Math.round(event.nativeEvent.layout.height))}
                style={{ position: "absolute", top: 0, left: 0, right: 0 }}
              >
                <SheetHandle
                  expanded={expanded}
                  onToggle={expandable ? () => setExpanded((value) => !value) : undefined}
                />
                {/* A sheet with an empty title and no trailing control draws no header: the grabber alone (the model sheet). */}
                {hasHeader ? <AndroidHeader {...props} sheet /> : null}
              </View>
            </GestureDetector>
          </MorphingSurface>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

function AndroidScene({ children, ...props }: ScreenLayoutProps) {
  const focused = useRouteFocused(props);
  return (
    // Always a native view. Without `collapsable` Android folds it away while the page has focus and unfolds it when another
    // page covers it. A page that mounts and takes focus at once is folded while React Native still makes its views ahead of
    // time on another thread: it then believes this one exists, never makes it again, and the app dies on the way back
    // ("Unable to find parentView for tag", React Native 0.88.1).
    <View
      collapsable={false}
      style={{ flex: 1 }}
      importantForAccessibility={focused ? "auto" : "no-hide-descendants"}
    >
      {children}
    </View>
  );
}

export function androidScreenLayout(props: ScreenLayoutProps) {
  return props.options.presentation === "transparentModal" ? (
    <AndroidSheet {...props} />
  ) : (
    <AndroidScene {...props} />
  );
}
