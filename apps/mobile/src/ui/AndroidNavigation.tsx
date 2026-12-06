import { Stack } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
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
} from "react";
import { StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import {
  ReduceMotion,
  cancelAnimation,
  useSharedValue,
  withSpring,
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
import { RECOIL, project, withMomentum } from "../components/liquid/motion";
import { boundRemoval } from "./sheetRemoval";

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

export function AndroidSheet({ children, ...props }: ScreenLayoutProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const focused = useRouteFocused(props);
  const [open, setOpen] = useState(true);
  const [allowRemove, setAllowRemove] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { width, height } = useWindowDimensions();
  const drag = useSharedValue(0);
  const touchBias = useSharedValue(0);
  const dragStart = useSharedValue(0);
  const releaseVelocity = useSharedValue(0);
  const pending = useRef<
    Parameters<typeof props.navigation.dispatch>[0] | null
  >(null);
  usePreventRemove(!allowRemove, ({ data }) => {
    if (pending.current) return;
    pending.current = boundRemoval(
      data.action,
      props.route.key,
      props.navigation.getState().key,
    );
    setOpen(false);
  });
  const closed = useCallback(() => setAllowRemove(true), []);
  const expandedNow = useRef(expanded);
  useEffect(() => {
    expandedNow.current = expanded;
  }, [expanded]);
  // A flick up catches the full height with a light tick (once, not again when already full).
  // A fitting sheet: as tall as its content, never taller than the screen, and no larger detent to grow to.
  const fitting = props.options.sheetAllowedDetents === "fitToContents";
  const expand = useCallback(() => {
    if (fitting) return;
    if (!expandedNow.current) haptics.threshold();
    setExpanded(true);
  }, [fitting]);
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
  // Where a released sheet would come to rest decides (inertia): past about a
  // third of its height it closes, so a short fast flick commits and a slow
  // drag of the same distance comes back.
  const dismissAt = Math.max(
    120,
    (height - insets.top - 24) * (expanded ? 1 : compactHeight) * 0.33,
  );
  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(open)
        .activeOffsetY([-10, 10])
        .onStart((event) => {
          touchBias.set(
            Math.max(-1, Math.min(1, (event.absoluteX / width) * 2 - 1)),
          );
          cancelAnimation(drag);
          releaseVelocity.set(0);
          dragStart.set(drag.get());
        })
        .onUpdate((event) => {
          const next = dragStart.get() + event.translationY;
          drag.set(next >= 0 ? next : next / (3 + Math.abs(next) / 100));
        })
        .onEnd((event) => {
          const velocity = event.velocityY;
          // Momentum: the spring (or the close) starts at the finger's speed.
          releaseVelocity.set(velocity);
          const landing = project(drag.get(), velocity);
          // A settle carries the finger's energy: a fast release recoils a
          // little, a slow one lands without overshoot.
          const settle = withMomentum(Math.abs(velocity) > ENERGY ? RECOIL : SETTLE, velocity);
          if (event.translationY < -80 || project(event.translationY, velocity) < -160) {
            scheduleOnRN(expand);
            drag.set(withSpring(0, settle));
          } else if (drag.get() > 8 && landing > dismissAt) {
            scheduleOnRN(dismiss);
          } else {
            drag.set(withSpring(0, settle));
          }
        })
        .onFinalize((_event, success) => {
          if (!success) drag.set(withSpring(0, SETTLE));
        }),
    [open, width, dismissAt, touchBias, drag, dragStart, releaseVelocity, dismiss, expand],
  );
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
      <View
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
          onLayout={fitting ? (event) => setAvailable(Math.round(event.nativeEvent.layout.height)) : undefined}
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
                <SheetExpand.Provider value={expandToFull}>{children}</SheetExpand.Provider>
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
                  onToggle={!fitting && compactHeight < 1 ? () => setExpanded((value) => !value) : undefined}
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
    <View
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
