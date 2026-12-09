// Lists: one row anatomy for every list in the app, in the September look:
// flat rows straight on the page, no cards and no hairlines.
//
//   [icon 21 secondary] 14 [Title 15 label ……………] [meta caption] [›|✓|value]
//                          [Detail 13 caption secondary, 1–2 lines]
//   15 pt above and below. Inside an InsetGroup the page's 24 pt padding is the
//   row's edge; in a plain list the row pads 20 on each side.
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useRef,
  type PropsWithChildren,
  type ReactNode,
} from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { COMMIT, CSS_EASE_OUT, DURATION } from "../components/liquid/motion";
import { ContextMenu, ValueMenu } from "./ActionMenu";
import { haptics } from "./haptics";
import { usePageSettled } from "../navigation/PageSettled";
import type { MenuItem } from "./menuModel";
import { Icon, T, Tap, type IconName } from "./primitives";
import { MONO, radius, space, useTheme } from "./theme";

const LEAD = 28;
/** A command as a row title: body size in MONO, a step smaller so it lines up optically. */
const MONO_TITLE = { fontFamily: MONO, fontSize: 14, letterSpacing: 0 } as const;
/** A disclosure chevron: 0° closed, 90° open, turning in 180 ms. */
const chevronTurn = (open?: boolean) => ({
  transform: [{ rotate: open ? "90deg" : "0deg" }],
  transitionProperty: "transform" as const,
  transitionDuration: DURATION.state,
  transitionTimingFunction: CSS_EASE_OUT,
});
/** Where the separator starts: the title's leading edge. */
export const rowInset = (leading: boolean) =>
  leading ? space.lg + LEAD + space.md : space.lg;

type Position = { last: boolean; inGroup: boolean };
const RowPosition = createContext<Position>({ last: true, inGroup: false });
/** The surface plain rows sit on, when it isn't `background` (the iPad sidebar's material). */
const RowSurface = createContext<string | null>(null);

/**
 * Plain rows inside draw on `color` instead of `background`: pass "transparent"
 * over a material. `lift` is the opaque colour the iOS long-press preview uses.
 */
export function ListSurface({ color, lift, children }: PropsWithChildren<{ color: string; lift?: string }>) {
  return <RowSurface.Provider value={lift ? `${color}|${lift}` : color}>{children}</RowSurface.Provider>;
}

/** A block of flat rows. Draws nothing itself; the page padding is the row edge. */
export function InsetGroup({
  children,
  style,
}: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  const rows = Children.toArray(children).filter(isValidElement);
  return (
    <View
      style={[
        style,
      ]}
    >
      {rows.map((row, index) => (
        <RowPosition.Provider
          key={row.key ?? index}
          value={{ last: index === rows.length - 1, inGroup: true }}
        >
          {row}
        </RowPosition.Provider>
      ))}
    </View>
  );
}

/** Separator slot for plain lists (`ItemSeparatorComponent`): rows are not ruled, so it draws nothing. */
export function ListSeparator(_: { leading?: boolean }) {
  return null;
}

/**
 * A group's heading: bold 17 pt ink (`sectionHeader`), an optional muted
 * tabular count, and one trailing text action ("New", "See all"). Collapsible headers put a rotating chevron after
 * the label and make the whole header the target.
 */
export function SectionHeader({
  title,
  leading,
  count,
  action,
  open,
  onToggle,
  inset = false,
  first = false,
  tag,
}: {
  title: string;
  /** A muted word on the trailing edge that describes the whole group ("Offline"). */
  tag?: string;
  /** A 15–16 pt glyph before the label (a shelf's icon, a task status). */
  leading?: ReactNode;
  count?: number;
  action?: { title: string; onPress: () => void; label?: string };
  open?: boolean;
  onToggle?: () => void;
  /** Align with rows inside an InsetGroup (adds the row's 16 pt). */
  inset?: boolean;
  /** No top padding (first section under the header). */
  first?: boolean;
}) {
  const { colors } = useTheme();
  const label = (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexShrink: 1 }}>
      {leading ? <View style={{ alignSelf: "center", marginEnd: 2 }}>{leading}</View> : null}
      <T variant="sectionHeader" accessibilityRole="header" numberOfLines={1} style={{ flexShrink: 1 }}>
        {title}
      </T>
      {count != null ? (
        <T variant="count" tone="muted">
          {count}
        </T>
      ) : null}
      {onToggle ? (
        <Animated.View style={[{ alignSelf: "center" }, chevronTurn(open)]}>
          <Icon name="chevron.right" size={11} color={colors.muted} />
        </Animated.View>
      ) : null}
    </View>
  );
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.md,
        // Twice the gap to the rows it heads, so the header reads as theirs.
        paddingTop: first ? 0 : 24,
        paddingBottom: space.xs,
      }}
    >
      {onToggle ? (
        <Tap
          label={`${title}, ${open ? "expanded" : "collapsed"}`}
          expanded={open}
          feedback="none"
          onPress={onToggle}
          // The header text is short; the target still reaches 44 pt.
          hitSlop={{ top: 14, bottom: 14, right: 24 }}
          style={{ flexDirection: "row", alignItems: "flex-end", minHeight: 0, flexShrink: 1 }}
        >
          {label}
        </Tap>
      ) : (
        label
      )}
      {tag && !action ? (
        <T variant="caption" tone="muted" numberOfLines={1}>
          {tag}
        </T>
      ) : null}
      {action ? (
        <Tap
          label={action.label ?? action.title}
          onPress={action.onPress}
          feedback="none"
          hitSlop={12}
          style={{ minHeight: 0, minWidth: 0, flexDirection: "row" }}
        >
          <T variant="label" tone="secondary">
            {action.title}
          </T>
        </Tap>
      ) : null}
    </View>
  );
}

/** Explanation under a group ("Deleted notes are removed after 30 days."). */
export function SectionFooter({ children }: { children: string; inset?: boolean }) {
  return (
    <T
      variant="caption"
      tone="muted"
      style={{ paddingTop: space.sm }}
    >
      {children}
    </T>
  );
}

export type SwipeAction = {
  title: string;
  icon: IconName;
  /** accent: pin · positive: done · negative: delete · neutral: archive. */
  tone: "accent" | "positive" | "negative" | "neutral";
  onPress: () => void;
  /** A full swipe (past 60 % of the row) commits this action; the outermost one only. */
  full?: boolean;
};

const ACTION_WIDTH = 74;

function SwipeActions({
  actions,
  side,
  translation,
  width,
  armed,
  close,
}: {
  actions: readonly SwipeAction[];
  side: "leading" | "trailing";
  translation: SharedValue<number>;
  /** The row's width, written on layout without a render. */
  width: SharedValue<number>;
  armed: SharedValue<boolean>;
  close: () => void;
}) {
  const { colors } = useTheme();
  const fill = (tone: SwipeAction["tone"]) =>
    tone === "neutral" ? "#8E8E93" : colors[tone];
  const outer = side === "trailing" ? actions[actions.length - 1] : actions[0];
  const fullAction = !!outer?.full;
  useAnimatedReaction(
    () => fullAction && width.get() > 0 && Math.abs(translation.get()) > width.get() * 0.6,
    (now, before) => {
      if (now === before) return;
      armed.set(!!now);
      if (now) scheduleOnRN(haptics.threshold);
    },
  );
  // The outermost action's colour fills everything the row uncovers, so an
  // overswipe reads as one surface (Mail). Crossing the threshold lifts its icon.
  const lift = useAnimatedStyle(() => ({
    transform: [
      { scale: withTiming(fullAction && width.get() > 0 && armed.get() ? 1.15 : 1, { duration: DURATION.press }) },
    ],
  }));
  const fillWidth = useAnimatedStyle(() => ({ width: Math.max(width.get(), ACTION_WIDTH * actions.length) }));
  return (
    <View style={{ flexDirection: "row", alignSelf: "stretch" }}>
      {outer && (
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: 0,
              bottom: 0,
              ...(side === "trailing" ? { end: 0 } : { start: 0 }),
              backgroundColor: fill(outer.tone),
            },
            fillWidth,
          ]}
        />
      )}
      {actions.map((action) => (
        <View key={action.title} style={{ width: ACTION_WIDTH, alignSelf: "stretch" }}>
          <Tap
            label={action.title}
            feedback="none"
            onPress={() => {
              close();
              action.onPress();
            }}
            style={{
              flex: 1,
              alignItems: "center",
              gap: space.xs,
              backgroundColor: fill(action.tone),
            }}
          >
            <Animated.View style={action === outer ? lift : undefined}>
              <Icon name={action.icon} size={20} color="#FFFFFF" />
            </Animated.View>
            <T variant="caption" style={{ color: "#FFFFFF" }} numberOfLines={1}>
              {action.title}
            </T>
          </Tap>
        </View>
      ))}
    </View>
  );
}

/**
 * Swipe actions on a row (gesture-handler's ReanimatedSwipeable). Release
 * velocity carries into the settle spring; Reduce Motion still reveals the
 * actions but without the rubber band.
 *
 * While an Android push slides the page in, the row is drawn without them:
 * the swipeable is about two thirds of a row's mount cost, and rows mounted
 * under a moving page delayed its first frame. They attach when the page
 * lands (`usePageSettled`); the rows drawn during the slide mount once more
 * then, after the motion, which is cheaper than holding the slide back.
 */
export function Swipeable({
  leading,
  trailing,
  children,
  background,
}: PropsWithChildren<{
  leading?: readonly SwipeAction[];
  trailing?: readonly SwipeAction[];
  background: string;
}>) {
  const settled = usePageSettled();
  if (!settled) return <View>{children}</View>;
  return (
    <SwipeableRow leading={leading} trailing={trailing} background={background}>
      {children}
    </SwipeableRow>
  );
}

function SwipeableRow({
  leading,
  trailing,
  children,
  background,
}: PropsWithChildren<{
  leading?: readonly SwipeAction[];
  trailing?: readonly SwipeAction[];
  background: string;
}>) {
  const ref = useRef<SwipeableMethods>(null);
  // A shared value, not state: as state, every row rendered a second time on mount, for its own width.
  const width = useSharedValue(0);
  const armed = useSharedValue(false);
  const close = () => ref.current?.close();
  const commit = (side: "leading" | "trailing") => {
    if (!armed.get()) return;
    armed.set(false);
    const list = side === "leading" ? leading : trailing;
    const action = side === "leading" ? list?.[0] : list?.[list.length - 1];
    if (!action?.full) return;
    haptics.commit();
    close();
    action.onPress();
  };
  return (
    <View onLayout={(e) => width.set(e.nativeEvent.layout.width)}>
      <ReanimatedSwipeable
        ref={ref}
        friction={1}
        overshootFriction={1}
        leftThreshold={ACTION_WIDTH / 2}
        rightThreshold={ACTION_WIDTH / 2}
        overshootLeft={!!leading?.[0]?.full}
        overshootRight={!!trailing?.[trailing.length - 1]?.full}
        animationOptions={COMMIT}
        childrenContainerStyle={{ backgroundColor: background }}
        onSwipeableWillOpen={(direction) =>
          // RNGH names the side the panel is dragged toward.
          commit(direction === "left" ? "trailing" : "leading")
        }
        renderLeftActions={
          leading?.length
            ? (_p, translation) => (
                <SwipeActions
                  actions={leading}
                  side="leading"
                  translation={translation}
                  width={width}
                  armed={armed}
                  close={close}
                />
              )
            : undefined
        }
        renderRightActions={
          trailing?.length
            ? (_p, translation) => (
                <SwipeActions
                  actions={trailing}
                  side="trailing"
                  translation={translation}
                  width={width}
                  armed={armed}
                  close={close}
                />
              )
            : undefined
        }
      >
        {children}
      </ReanimatedSwipeable>
    </View>
  );
}

export type ListRowProps = {
  title: string;
  subtitle?: string;
  subtitleLines?: number;
  /** A trouble line under the subtitle, in the danger tone (a schedule whose last run failed). */
  warning?: string;
  /** "middle" for paths: ~/projects/…/mobile. */
  subtitleEllipsize?: "tail" | "middle";
  titleLines?: number;
  /** Machine text (a command, a path): the title in MONO. */
  mono?: boolean;
  /** An icon (20 pt, `secondary`) or any 28 pt node: a status glyph, provider mark, project dot. */
  leading?: IconName | ReactNode;
  /** Trailing time or count, `muted`, tabular. */
  meta?: string;
  /** Trailing current value. With `valueMenu` it opens that menu (⌄). */
  value?: string;
  valueMenu?: readonly MenuItem[];
  /** A trailing checkmark: this row is the chosen option. */
  checked?: boolean;
  /** A push row: trailing chevron. */
  chevron?: boolean;
  /** Any trailing control (a Toggle). */
  trailing?: ReactNode;
  /** Selected in a sidebar or rail: `accentSoft` fill. */
  selected?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  /** Greyed but still pressable: a machine that is offline and shown from its cache. */
  dimmed?: boolean;
  /** The title in `secondary`: an item that is switched off (a paused schedule). */
  quiet?: boolean;
  onPress?: () => void;
  /** Accessible name when the title alone says too little. */
  label?: string;
  /** Long-press actions (iOS native context menu, Android themed menu). */
  menu?: readonly MenuItem[];
  menuTitle?: string;
  swipe?: { leading?: readonly SwipeAction[]; trailing?: readonly SwipeAction[] };
  /** Draw the inset hairline under this row in a plain list. InsetGroup does this itself. */
  separator?: boolean;
};

/** The one list row. See the anatomy at the top of this file. */
export function ListRow(props: ListRowProps) {
  const {
    title,
    subtitle,
    subtitleLines = 2,
    warning,
    subtitleEllipsize = "tail",
    titleLines = 1,
    mono,
    leading,
    meta,
    value,
    valueMenu,
    checked,
    chevron,
    trailing,
    selected,
    destructive,
    disabled,
    dimmed,
    quiet,
    onPress,
    label,
    menu,
    menuTitle,
    swipe,
    separator,
  } = props;
  const { colors } = useTheme();
  const position = useContext(RowPosition);
  const [surface, lift] = (useContext(RowSurface) ?? "").split("|");
  const background = selected
    ? colors.raised
    : position.inGroup
      ? "transparent"
      : surface || colors.background;
  const hasLeading = leading != null && leading !== false;
  void separator;
  const lead = hasLeading ? (
    <View style={{ minWidth: 21, alignItems: "center", justifyContent: "center" }}>
      {typeof leading === "string" ? (
        <Icon
          name={leading as IconName}
          color={destructive ? colors.negative : selected ? colors.ink : colors.secondary}
        />
      ) : (
        leading
      )}
    </View>
  ) : null;
  const valueInner = value ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1 }}>
      <T variant="label" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {value}
      </T>
      {valueMenu ? (
        <Icon name="chevron.up.chevron.down" size={13} color={colors.muted} />
      ) : null}
    </View>
  ) : null;
  const valueText = valueInner ? <View style={{ flexShrink: 1, maxWidth: "55%" }}>{valueInner}</View> : null;
  const end =
    trailing ??
    (checked ? (
      <Icon name="checkmark" size={17} color={colors.ink} />
    ) : chevron ? (
      <Icon name="chevron.right" size={13} color={colors.muted} />
    ) : null);
  const bodyStyle: ViewStyle = {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: 44,
    paddingVertical: 15,
    paddingHorizontal: position.inGroup ? (selected ? 12 : 0) : space.lg,
    ...(dimmed ? { opacity: 0.55 } : null),
  };
  const titles = (
    <View style={{ flex: 1, gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
        <T
          variant="label"
          tone={destructive ? "negative" : quiet ? "secondary" : "ink"}
          numberOfLines={titleLines}
          style={[{ flex: 1 }, mono ? MONO_TITLE : null]}
        >
          {title}
        </T>
        {meta ? (
          <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
            {meta}
          </T>
        ) : null}
      </View>
      {subtitle ? (
        <T variant="caption" tone="secondary" numberOfLines={subtitleLines} ellipsizeMode={subtitleEllipsize}>
          {subtitle}
        </T>
      ) : null}
      {warning ? (
        <T variant="caption" tone="negative" numberOfLines={2}>
          {warning}
        </T>
      ) : null}
    </View>
  );
  const body = (
    <View style={bodyStyle}>
      {lead}
      {titles}
      {valueText}
      {end}
    </View>
  );
  const hairline = null;
  const a11y = label ?? [title, subtitle, warning, value, meta, checked ? "selected" : ""].filter(Boolean).join(", ");
  let row: ReactNode;
  if (valueMenu) {
    // The menu grows out of the value and returns into it; the row's name stays put.
    row = (
      <ValueMenu
        items={valueMenu}
        title={title}
        label={a11y}
        disabled={disabled}
        style={[bodyStyle, { backgroundColor: background }]}
        valueStyle={{ maxWidth: "55%" }}
      >
        {(anchor) => (
          <>
            {lead}
            {titles}
            {valueInner ? anchor(valueInner) : null}
            {end}
          </>
        )}
      </ValueMenu>
    );
  } else if (menu?.length) {
    row = (
      <ContextMenu items={menu} title={menuTitle ?? title} surface={lift || background} radius={position.inGroup ? radius.md : 0}>
        {({ onLongPress }) => (
          <Tap
            label={a11y}
            selected={checked || selected}
            disabled={disabled}
            onPress={onPress}
            onLongPress={onLongPress}
            style={{ backgroundColor: background, borderRadius: selected ? 12 : 0 }}
          >
            {body}
          </Tap>
        )}
      </ContextMenu>
    );
  } else if (onPress) {
    row = (
      <Tap
        label={a11y}
        selected={checked || selected}
        disabled={disabled}
        onPress={onPress}
        style={{ backgroundColor: background, borderRadius: selected ? 12 : 0 }}
      >
        {body}
      </Tap>
    );
  } else {
    row = (
      <View accessible accessibilityLabel={a11y} style={{ backgroundColor: background }}>
        {body}
      </View>
    );
  }
  if (swipe && (swipe.leading?.length || swipe.trailing?.length))
    row = (
      <Swipeable leading={swipe.leading} trailing={swipe.trailing} background={background}>
        {row}
      </Swipeable>
    );
  return (
    <View>
      {row}
      {hairline}
    </View>
  );
}

/** A disclosure inside a list ("Thread notes 3 ›"), aligned to the row text edge. */
export function DisclosureRow({
  title,
  count,
  open,
  onToggle,
  indent = 0,
}: {
  title: string;
  count?: number;
  open: boolean;
  onToggle: () => void;
  indent?: number;
}) {
  const { colors } = useTheme();
  return (
    <Tap
      label={`${title}${count != null ? `, ${count}` : ""}, ${open ? "expanded" : "collapsed"}`}
      expanded={open}
      feedback="highlight"
      onPress={onToggle}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingStart: space.lg + indent,
        paddingEnd: space.lg,
      }}
    >
      <T variant="caption" tone="secondary">
        {title}
      </T>
      {count != null ? (
        <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
          {count}
        </T>
      ) : null}
      <Animated.View style={chevronTurn(open)}>
        <Icon name="chevron.right" size={11} color={colors.muted} />
      </Animated.View>
    </Tap>
  );
}
