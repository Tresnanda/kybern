// PageChrome: the one header every page and sheet uses, built from the glass
// kit (GlassMenuButton, the header's menu circle, lives here too).
//
//   large    top-level pages (Threads, Notes, Tasks, Projects, Settings,
//            Machines, Pull requests, Activity): a 40 pt September title at the
//            top of the content that scrolls away; as it passes under the
//            chrome a small centred title fades in.
//   inline   pages inside a thread or item (Changes, a note, a task, a pull):
//            the small centred title from the start.
//
//   ┌──────────────────────────────────────────────────────┐
//   │ (‹)              Small title               (⌕) (…)   │  FloatingHeader
//   │ Large title                                          │  (large: in the content)
//   │ content scrolls under a ProgressiveEdge …            │
//
// Glass circles on both sides (back by default, actions on the right), no
// native header: the native header's bar items draw their own glass. The
// screen hands its scroller the chrome's scroll props:
//
//   <PageChrome title="Notes" variant="large" actions={[…]}>
//     <ChromePage>…</ChromePage>                    // a Page that scrolls under it
//   </PageChrome>
//
//   // or a list
//   const chrome = useChromeScroll();
//   <Animated.FlatList {...chrome.scrollProps}
//     contentContainerStyle={{ paddingTop: chrome.contentTop }}
//     ListHeaderComponent={<PageTitle />} … />
//
// Sheets keep the platform sheet and its header; `SheetChrome` puts a glass
// Done pill in it and, on iOS, the title as a large heading in the content
// (Synara's Connections sheet). Sheet content must stay a root ScrollView.
import { Stack, router, useNavigation } from "expo-router";
import {
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  Platform,
  View,
  type FlatListProps,
  type RefreshControlProps,
  ScrollView,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import Animated, {
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { measureTrigger } from "../measure";
import { useMenuSurface } from "../ActionMenu";
import type { MenuItem } from "../menuModel";
import { T, type IconName } from "../primitives";
import { CONTENT_MAX_WIDTH, useTheme } from "../theme";
import { PullRefresh } from "../PullRefresh";
import { FloatingHeader, HEADER_ROW } from "./FloatingHeader";
import { GlassCircleButton } from "./GlassCircleButton";
import { DonePill } from "./GlassPill";
import { GLASS_HIDDEN } from "./mode";
import { ProgressiveEdge, SHEET_EDGE } from "./ProgressiveEdge";
import { useSheetFit } from "../AndroidNavigation";

/** Space between the chrome and the first content (the large title or the page). */
const GAP = { large: 4, inline: 16 } as const;
/** Large title's breathing room before the content. */
const TITLE_BOTTOM = 16;
/** How far the bottom bar's edge reaches above it, clear at its top. */
const EDGE_FADE = 24;

export type PageAction =
  | { icon: IconName; label: string; onPress: () => void; disabled?: boolean; selected?: boolean }
  /** A text action ("Edit", "Save") on a glass pill. */
  | { text: string; label?: string; onPress: () => void; disabled?: boolean; prominent?: boolean }
  /** A glass circle the themed menu grows out of. */
  | { menu: readonly MenuItem[]; label: string; title?: string; icon?: IconName };

type Chrome = {
  scrollY: SharedValue<number>;
  /** The measured header (safe area included). */
  top: number;
  large: boolean;
  title: string;
  titleHeight: SharedValue<number>;
  /** The bottom bar's measured height (safe area included), 0 without one. */
  bottom: number;
};
const ChromeContext = createContext<Chrome | null>(null);

/** Back to the previous page, or Home when the page was opened on its own. */
export function goBack() {
  if (router.canGoBack()) router.back();
  else router.replace("/");
}

export function BackCircle({ label = "Back", onPress = goBack }: { label?: string; onPress?: () => void }) {
  return (
    <GlassCircleButton
      name={Platform.OS === "android" ? "arrow.left" : "chevron.left"}
      label={label}
      onPress={onPress}
    />
  );
}

/** The glass "…" circle with the themed menu growing out of it. */
export function GlassMenuButton({
  items,
  title,
  label,
  icon = "ellipsis",
  disabled,
  onOpen,
}: {
  items: readonly MenuItem[];
  title?: string;
  label: string;
  icon?: IconName;
  disabled?: boolean;
  /** Called as the menu opens (refresh what its items show). */
  onOpen?: () => void;
}) {
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  return (
    <>
      {/* The menu redraws the glyph where the circle sits while it grows out of
          it, so the circle steps aside for that moment (no fade). */}
      <View ref={anchor} collapsable={false} style={menu.active ? GLASS_HIDDEN : undefined}>
        <GlassCircleButton
          name={icon}
          label={label}
          disabled={disabled}
          expanded={menu.active}
          onPress={() => {
            onOpen?.();
            measureTrigger(anchor.current, (origin) =>
              menu.show({ items, title, origin, sourceIcon: icon }),
            );
          }}
        />
      </View>
      {menu.element}
    </>
  );
}

function Action({ action }: { action: PageAction }) {
  if ("menu" in action)
    return <GlassMenuButton items={action.menu} title={action.title} label={action.label} icon={action.icon} />;
  if ("text" in action)
    return (
      <DonePill
        own
        height={44}
        label={action.label ?? action.text}
        title={action.text}
        onPress={action.onPress}
        disabled={action.disabled}
        prominent={action.prominent}
      />
    );
  return (
    <GlassCircleButton
      name={action.icon}
      label={action.label}
      onPress={action.onPress}
      disabled={action.disabled}
      selected={action.selected}
    />
  );
}

/** The trailing glass controls, 8 pt apart. */
export function PageActions({ actions }: { actions: readonly (PageAction | false | null | undefined)[] }) {
  const shown = actions.filter((a): a is PageAction => !!a);
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {shown.map((action) => (
        <Action key={"text" in action ? action.text : action.label} action={action} />
      ))}
    </View>
  );
}

function SmallTitle({ chrome, after }: { chrome: Chrome; after?: number }) {
  const { scrollY, titleHeight, large } = chrome;
  // The small title arrives as the page's own title finishes passing under the
  // chrome. Opacity only, on the UI thread; nothing travels.
  const hidden = large || after != null;
  const style = useAnimatedStyle(() => {
    if (!hidden) return { opacity: 1 };
    const end = large ? GAP.large + Math.max(titleHeight.get(), 1) : Math.max(after ?? 1, 1);
    return { opacity: interpolate(scrollY.get(), [end * 0.55, end], [0, 1], "clamp") };
  });
  return (
    <Animated.View style={style} importantForAccessibility={hidden ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={hidden}>
      <T variant="label" numberOfLines={1} accessibilityRole={hidden ? undefined : "header"} style={{ fontSize: 17, lineHeight: 22 }}>
        {chrome.title}
      </T>
    </Animated.View>
  );
}

export function PageChrome({
  title,
  variant = "inline",
  actions = [],
  left,
  center,
  accessory,
  titleAfter,
  bottom,
  solidHeader,
  children,
}: PropsWithChildren<{
  title: string;
  variant?: "large" | "inline";
  /** Trailing glass controls. */
  actions?: readonly (PageAction | false | null | undefined)[];
  /** Leading slot; defaults to the back circle when there is somewhere to go back to. `null` for none. */
  left?: ReactNode;
  /** Replaces the small title (a pill, a segmented control). */
  center?: ReactNode;
  /** Floats under the header row (a pinned search or selection bar). */
  accessory?: ReactNode;
  /**
   * Inline pages whose content opens with its own title (a note, a task, a
   * project): the small title fades in once this many points have scrolled.
   */
  titleAfter?: number;
  /**
   * A bar pinned to the bottom (an editor's full-width Save): the page dissolves into it through a ProgressiveEdge and
   * the content pads to clear it.
   */
  bottom?: ReactNode;
  /** Keep scrolled content from showing through the header row (a form whose fields pass under the title). */
  solidHeader?: boolean;
}>) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const scrollY = useSharedValue(0);
  const titleHeight = useSharedValue(0);
  const [top, setTop] = useState(insets.top + HEADER_ROW);
  const [barHeight, setBarHeight] = useState(0);
  const bar = bottom ? barHeight : 0;
  const large = variant === "large";
  const chrome = useMemo<Chrome>(
    () => ({ scrollY, top, large, title, titleHeight, bottom: bar }),
    [scrollY, top, large, title, titleHeight, bar],
  );
  const leading = left !== undefined ? left : navigation.canGoBack() ? <BackCircle /> : null;
  return (
    <ChromeContext.Provider value={chrome}>
      {/* The title stays in the options for the back menu and VoiceOver's screen name. */}
      <Stack.Screen options={{ title, headerShown: false }} />
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        {children}
        <FloatingHeader
          scrollY={scrollY}
          onHeight={setTop}
          solidRow={solidHeader}
          left={leading}
          center={center ?? <SmallTitle chrome={chrome} after={titleAfter} />}
          right={<PageActions actions={actions} />}
        >
          {accessory}
        </FloatingHeader>
        {bottom ? (
          <>
            <ProgressiveEdge edge="bottom" height={bar + EDGE_FADE} solid={Math.max(0, bar - 12)} blur={false} />
            <View
              pointerEvents="box-none"
              onLayout={(event) => setBarHeight(Math.round(event.nativeEvent.layout.height))}
              style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 24, paddingTop: 12, paddingBottom: insets.bottom + 12 }}
            >
              <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center" }}>{bottom}</View>
            </View>
          </>
        ) : null}
      </View>
    </ChromeContext.Provider>
  );
}

function useChrome() {
  const chrome = useContext(ChromeContext);
  if (!chrome) throw new Error("useChromeScroll needs a PageChrome around it");
  return chrome;
}

/**
 * What a scroller under PageChrome needs: its scroll handler (an Animated
 * scroller: `Animated.ScrollView`, `Animated.FlatList`), the content's top
 * padding, and the refresh spinner's offset so it shows below the chrome.
 */
export function useChromeScroll() {
  const chrome = useChrome();
  const { scrollY, top, large, bottom } = chrome;
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.set(event.contentOffset.y);
    },
  });
  return {
    scrollY,
    top,
    contentTop: top + (large ? GAP.large : GAP.inline),
    refreshOffset: top,
    bottom,
    scrollProps: {
      onScroll,
      scrollEventThrottle: 16,
      contentInsetAdjustmentBehavior: "never" as const,
      automaticallyAdjustContentInsets: false,
      scrollIndicatorInsets: { top, bottom },
    },
  };
}

/** The scroll offset alone, for a scroller that already has its own handler. */
export function useChromeOffset() {
  return useChrome().scrollY;
}

/**
 * The large title, first in the page's content (a list's header). Pulled
 * past the top it grows a little from its leading edge, like iOS's.
 */
export function PageTitle({ children }: { children?: ReactNode }) {
  const chrome = useChrome();
  const { scrollY, titleHeight } = chrome;
  const stretch = useAnimatedStyle(() => ({
    transform: [{ scale: interpolate(scrollY.get(), [-160, 0], [1.08, 1], "clamp") }],
  }));
  if (!chrome.large) return null;
  return (
    <Animated.View
      onLayout={(event) => titleHeight.set(event.nativeEvent.layout.height)}
      style={[{ paddingBottom: TITLE_BOTTOM, transformOrigin: "left" }, stretch]}
    >
      <T variant="largeTitle" accessibilityRole="header" numberOfLines={2}>
        {chrome.title}
      </T>
      {children}
    </Animated.View>
  );
}

/**
 * `Page` under PageChrome: the same September padding, scrolling under the
 * chrome, the large title first on large pages.
 */
export function ChromePage({
  children,
  scroll = true,
  refreshControl,
  pull,
  scrollRef,
  contentStyle,
}: PropsWithChildren<{
  scroll?: boolean;
  /** iOS's native refresh control. Android ignores it; pass `pull` for the app's own. */
  refreshControl?: ReactElement<any>;
  pull?: { refreshing: boolean; onRefresh: () => void; label: string };
  scrollRef?: Ref<ScrollView>;
  contentStyle?: StyleProp<ViewStyle>;
}>) {
  const insets = useSafeAreaInsets();
  const chrome = useChromeScroll();
  const content: ViewStyle = {
    padding: 24,
    paddingTop: chrome.contentTop,
    paddingBottom: chrome.bottom ? chrome.bottom + 16 : insets.bottom + 28,
    width: "100%",
    maxWidth: CONTENT_MAX_WIDTH,
    alignSelf: "center",
  };
  if (!scroll)
    return (
      <View style={[{ flex: 1 }, content, contentStyle]}>
        <PageTitle />
        {children}
      </View>
    );
  const page = (
    <Animated.ScrollView
      ref={scrollRef as Ref<Animated.ScrollView>}
      {...chrome.scrollProps}
      refreshControl={
        Platform.OS === "ios" && isValidElement<RefreshControlProps>(refreshControl)
          ? cloneElement(refreshControl, { progressViewOffset: chrome.refreshOffset })
          : undefined
      }
      style={{ flex: 1 }}
      contentContainerStyle={[content, contentStyle]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
    >
      <PageTitle />
      {children}
    </Animated.ScrollView>
  );
  if (!pull || Platform.OS !== "android") return page;
  return (
    <PullRefresh offset={chrome.scrollY} refreshing={pull.refreshing} onRefresh={pull.onRefresh} label={pull.label}>
      {page}
    </PullRefresh>
  );
}

/** Content that doesn't scroll vertically (a sideways board): it starts below the chrome. */
export function ChromeInset({ children, style }: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  const { top } = useChrome();
  return <View style={[{ flex: 1, paddingTop: top + GAP.inline }, style]}>{children}</View>;
}

/**
 * A FlatList under PageChrome: its content starts below the chrome, the large
 * title heads the list, a refresh spinner shows below the chrome, and with
 * `pull` Android gets the app's own pull-to-refresh.
 */
export function ChromeList<T>({
  contentContainerStyle,
  refreshControl,
  ListHeaderComponent,
  pull,
  data,
  renderItem,
  ...props
}: Omit<FlatListProps<T>, "onScroll"> & {
  pull?: { refreshing: boolean; onRefresh: () => void; label: string };
}) {
  const chrome = useChromeScroll();
  const header = (
    <>
      <PageTitle />
      {isValidElement(ListHeaderComponent)
        ? ListHeaderComponent
        : ListHeaderComponent
          ? createElement(ListHeaderComponent)
          : null}
    </>
  );
  const list = (
    <Animated.FlatList<T>
      {...(props as object)}
      data={data}
      renderItem={renderItem}
      {...chrome.scrollProps}
      contentContainerStyle={[contentContainerStyle, { paddingTop: chrome.contentTop }]}
      refreshControl={
        Platform.OS === "ios" && isValidElement<RefreshControlProps>(refreshControl)
          ? cloneElement(refreshControl, { progressViewOffset: chrome.refreshOffset })
          : undefined
      }
      ListHeaderComponent={header}
    />
  );
  if (!pull) return list;
  return (
    <PullRefresh offset={chrome.scrollY} refreshing={pull.refreshing} onRefresh={pull.onRefresh} label={pull.label}>
      {list}
    </PullRefresh>
  );
}

/**
 * A sheet's header: the platform sheet keeps its grabber and drag, the close is
 * a glass Done pill, and the title is a heading at the top of the content on
 * both platforms (render `<SheetTitle>` first in the sheet's ScrollView), so an
 * Android sheet has the same layout as the iOS one.
 */
export function SheetChrome({
  title,
  doneLabel,
  done = "Done",
  onDone = goBack,
  left,
}: {
  title: string;
  /** What the pill closes ("Close review"). */
  doneLabel: string;
  done?: string;
  onDone?: () => void;
  left?: () => ReactNode;
}) {
  return (
    <Stack.Screen
      options={{
        title,
        headerTitle: "",
        headerShadowVisible: false,
        ...(left ? { headerLeft: left } : null),
        headerRight: () => <DonePill label={doneLabel} title={done} onPress={onDone} />,
      }}
    />
  );
}

/**
 * A short sheet sized to its content: the title sits in the header beside Done
 * instead of as a large heading, and the content doesn't scroll. Android's sheet
 * draws that header and measures the content (`useSheetFit`); iOS's form sheet
 * has no header, so the row is drawn here. It asks for the `fitToContents` detent
 * itself, so a route registered with the ordinary sheet detents fits too (no gap
 * under Done on a short list); it scrolls only past the screen's height.
 */
export function FitSheet({
  title,
  doneLabel,
  done = "Done",
  children,
}: PropsWithChildren<{ title: string; doneLabel: string; done?: string }>) {
  const report = useSheetFit();
  const { colors } = useTheme();
  const android = Platform.OS === "android";
  return (
    <>
      {android ? (
        <Stack.Screen
          options={{
            title,
            sheetAllowedDetents: "fitToContents",
            headerShadowVisible: false,
            headerRight: () => <DonePill label={doneLabel} title={done} onPress={goBack} />,
          }}
        />
      ) : (
        <Stack.Screen options={{ title, sheetAllowedDetents: "fitToContents", headerShown: false }} />
      )}
      {/* Sized by its content; it scrolls only if that is taller than the screen. */}
      <ScrollView
        style={{ flexGrow: 0, backgroundColor: android ? undefined : colors.background }}
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={report ? (_, height) => report(Math.ceil(height)) : undefined}
        contentContainerStyle={{
          paddingTop: android ? SHEET_EDGE : 12,
          paddingHorizontal: 24,
          paddingBottom: 16,
          width: "100%",
          maxWidth: CONTENT_MAX_WIDTH,
          alignSelf: "center",
        }}
      >
        {android ? null : (
          <View style={{ flexDirection: "row", alignItems: "center", minHeight: 44, marginBottom: 4 }}>
            {/* Centred like a sheet header's title; the pill's slot is mirrored so it stays centred. */}
            <View style={{ width: 80 }} />
            <T variant="label" accessibilityRole="header" numberOfLines={1} style={{ flex: 1, textAlign: "center", fontSize: 17, fontWeight: "600" }}>
              {title}
            </T>
            <View style={{ width: 80, alignItems: "flex-end" }}>
              <DonePill label={doneLabel} title={done} onPress={goBack} own />
            </View>
          </View>
        )}
        {children}
      </ScrollView>
    </>
  );
}

/**
 * The sheet's title: a `title` heading first in the content, on both platforms.
 * On Android the content runs `SHEET_EDGE` up under the sheet's header, so the
 * title starts that much lower and rests clear of the fade.
 */
export function SheetTitle({ title, style }: { title: string; style?: StyleProp<TextStyle> }) {
  return (
    <T
      variant="title"
      accessibilityRole="header"
      numberOfLines={2}
      style={[{ marginTop: Platform.OS === "android" ? SHEET_EDGE : 0, marginBottom: 16 }, style]}
    >
      {title}
    </T>
  );
}
