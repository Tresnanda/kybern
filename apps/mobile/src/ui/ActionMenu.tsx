// Action menus: one item model (menuModel.ts) and one presenter
// (`useMenuSurface`), so every menu opens and closes with the thread "…" menu's
// motion: the same MorphingMenu props (auto placement, MENU_WIDTH, the trigger
// redrawn on an opaque surface, the same springs, the trigger hidden at
// GLASS_HIDDEN while the menu is up). No native UIContextMenu or pull-down.
//
//   ContextMenu     long-press on a row: the menu grows out of the row at the touch point.
//   MenuButton      tap a button or a value ("…", "Medium ⌄"): the trigger becomes the menu.
//   ValueMenu       tap a "Name   value ⌄" row: the menu grows out of the value; the name stays.
//   GlassMenuButton the glass "…" circle (PageChrome; the thread menu, the page headers).
//   HeaderActions   the header's trailing icon buttons, text buttons and "…".
//
// Screens with a custom trigger (the space pill, the PR sheet's "…" and merge ⌄)
// call `useMenuSurface().show()` themselves. Never render MorphingMenu directly
// for a menu of items; only the composer's attachment and send-mode menus,
// which aren't item menus, do.
//
// Item actions run the moment an item is chosen on Android, and the menu fades
// away in 100 ms instead of morphing back, so a page the action pushes never
// waits for the close (`menuChoice`). iOS morphs back and runs them once the
// menu has closed, because UIKit can't present a sheet or alert while the
// menu's Modal is still up. A plain dismiss morphs back on both.
import { Stack } from "expo-router";
import {
  Fragment,
  useCallback,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Platform,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type Insets,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { MorphingMenu, type MenuOrigin } from "../components/liquid/MorphingMenu";
import { DURATION } from "../components/liquid/motion";
import { haptics } from "./haptics";
import { measureTrigger } from "./measure";
import { menuAt, menuChoice, titledMenuSections, type MenuItem, type MenuSection } from "./menuModel";
import {
  Icon,
  IconButton,
  T,
  Tap,
  type IconName,
} from "./primitives";
import { radius, space, useTheme } from "./theme";
import { GLASS_HIDDEN } from "./glass/mode";

export type { MenuItem } from "./menuModel";

/** One row of the themed menu, as September drew it: 17 pt icon, 14 pt label, 44 pt tall. */
function MenuRow({
  item,
  leading,
  onSelect,
}: {
  item: MenuItem;
  leading: boolean;
  onSelect: (item: MenuItem) => void;
}) {
  const { colors } = useTheme();
  const tint = item.destructive ? colors.negative : colors.ink;
  return (
    <Tap
      label={item.title}
      hint={item.children ? "Opens a submenu" : undefined}
      selected={item.checked}
      disabled={item.disabled}
      onPress={() => onSelect(item)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "flex-start",
        gap: 9,
        minHeight: 44,
        paddingHorizontal: 10,
        paddingVertical: 4,
      }}
    >
      {leading && (
        <View style={{ width: 17, alignItems: "center" }}>
          {item.leading ?? (item.icon && <Icon name={item.icon} size={17} color={tint} />)}
        </View>
      )}
      <View style={{ flex: 1 }}>
        <T
          variant="label"
          tone={item.destructive ? "negative" : "ink"}
          numberOfLines={2}
          style={{ fontSize: 14, lineHeight: 20 }}
        >
          {item.title}
        </T>
        {item.subtitle ? (
          <T variant="caption" tone="secondary" numberOfLines={2}>
            {item.subtitle}
          </T>
        ) : null}
      </View>
      {item.checked ? (
        <Icon name="checkmark" size={15} color={colors.ink} />
      ) : item.children ? (
        <Icon name="chevron.right" size={12} color={colors.muted} />
      ) : null}
    </Tap>
  );
}

/**
 * The themed menu's content: an optional title naming the object, sections with
 * hairline dividers, and submenus that replace the list in place (the surface
 * morphs to the new height) behind a "‹ Status" back row.
 */
export function MenuPanel({
  items,
  title,
  onSelect,
}: {
  items: readonly MenuItem[];
  title?: string;
  onSelect: (item: MenuItem) => void;
}) {
  const { colors } = useTheme();
  const [path, setPath] = useState<string[]>([]);
  // The first list arrives with the surface's own morph; only a submenu swap
  // cross-fades (a layout animation on the first mount would also run inside
  // Android's modal window while the silhouette is still growing).
  const [navigated, setNavigated] = useState(false);
  const go = (next: string[]) => {
    setNavigated(true);
    setPath(next);
  };
  const level = menuAt(items, path) ?? [...items];
  const sections = titledMenuSections(level);
  const leading = level.some(
    (item) => item.icon || item.leading || item.children?.some((child) => child.icon || child.leading),
  );
  const heading = path.length ? path[path.length - 1] : title;
  return (
    <Animated.View key={path.join("/")} entering={navigated ? FadeIn.duration(DURATION.scrim) : undefined}>
      {path.length ? (
        <Tap
          label={`Back to ${path.length > 1 ? path[path.length - 2] : (title ?? "menu")}`}
          onPress={() => go(path.slice(0, -1))}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-start",
            gap: space.sm,
            minHeight: 44,
            paddingHorizontal: 10,
          }}
        >
          <Icon name="chevron.left" size={14} color={colors.secondary} />
          <T variant="caption" tone="secondary" numberOfLines={1}>
            {heading}
          </T>
        </Tap>
      ) : heading ? (
        <T
          variant="caption"
          tone="secondary"
          numberOfLines={2}
          accessibilityRole="header"
          style={{ paddingHorizontal: 10, paddingTop: space.sm, paddingBottom: space.xs }}
        >
          {heading}
        </T>
      ) : null}
      {sections.map((section, index) => (
        <Fragment key={index}>
          {index > 0 || heading ? (
            // Inset like the desktop menu: the rule never runs to the menu's edge.
            <View
              style={{
                height: StyleSheet.hairlineWidth,
                backgroundColor: colors.line,
                marginVertical: space.xs,
                marginHorizontal: 10,
              }}
            />
          ) : null}
          {sectionLabel(section, heading) ? (
            <T
              variant="caption"
              tone="muted"
              numberOfLines={1}
              accessibilityRole="header"
              style={{ paddingHorizontal: 10, paddingTop: index > 0 || heading ? space.xs : space.sm, paddingBottom: 2 }}
            >
              {sectionLabel(section, heading)}
            </T>
          ) : null}
          {section.items.map((item, row) => (
            <MenuRow
              // Titles can repeat (two computers with one name); the position keeps rows apart.
              key={`${row}:${item.title}`}
              item={item}
              leading={leading}
              onSelect={(picked) => {
                if (picked.children) go([...path, picked.title]);
                else onSelect(picked);
              }}
            />
          ))}
        </Fragment>
      ))}
    </Animated.View>
  );
}

/**
 * The label over a menu section: its inline group's title, unless it only repeats
 * the menu's heading or its one row ("All" over "All projects").
 */
function sectionLabel(section: MenuSection, heading: string | undefined): string | undefined {
  const label = section.title;
  if (!label || label === heading) return undefined;
  if (section.items.length === 1 && section.items[0]!.title.toLowerCase().startsWith(label.toLowerCase())) return undefined;
  return label;
}

type SurfaceRequest = {
  items: readonly MenuItem[];
  title?: string;
  origin: MenuOrigin;
  point?: { x: number; y: number };
  sourceIcon?: IconName | null;
  /** A long-pressed row, redrawn above the dim layer while the menu is open. */
  lifted?: ReactNode;
  /** A custom trigger's content, redrawn at the origin while the menu grows out of it. */
  source?: ReactNode;
  originRadius?: number;
  /** The trigger has no surface of its own: the menu cross-fades into it (`MorphingMenu`). */
  bare?: boolean;
};

/**
 * The one menu presenter: `show()` with the trigger's window rect, render
 * `element` anywhere in the tree, and hide the trigger with GLASS_HIDDEN while
 * `active` (the menu redraws it). Every item menu goes through here.
 */
export function useMenuSurface() {
  const [request, setRequest] = useState<SurfaceRequest | null>(null);
  const [open, setOpen] = useState(false);
  const [exit, setExit] = useState<"morph" | "fade">("morph");
  // The menu has shrunk back into its trigger: the trigger shows again under its last frames.
  const [returned, setReturned] = useState(false);
  const pending = useRef<(() => void) | undefined>(undefined);
  // Each request is its own menu: an action that opens another menu from this
  // surface while the first is still closing must not be cleared by its close.
  const generation = useRef(0);
  const show = useCallback((next: SurfaceRequest) => {
    pending.current = undefined;
    generation.current += 1;
    setExit("morph");
    setReturned(false);
    setRequest(next);
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  const closedFor = useCallback((closing: number) => {
    if (closing !== generation.current) return;
    setRequest(null);
    const action = pending.current;
    pending.current = undefined;
    action?.();
  }, []);
  const current = generation.current;
  const element = request ? (
    <MorphingMenu
      key={current}
      origin={request.origin}
      point={request.point}
      placement="auto"
      sourceIcon={request.sourceIcon ?? null}
      source={request.source}
      bare={request.bare}
      originRadius={request.originRadius}
      lifted={request.lifted}
      scrim={request.lifted != null}
      dismissLabel="Close menu"
      open={open}
      exit={exit}
      onClose={close}
      onClosed={() => closedFor(current)}
      onReturned={() => {
        if (current === generation.current) setReturned(true);
      }}
    >
      <MenuPanel
        items={request.items}
        title={request.title}
        onSelect={(item) => {
          const choice = menuChoice(Platform.OS);
          setExit(choice.exit);
          close();
          if (choice.run === "now") item.onPress?.();
          else pending.current = item.onPress;
        }}
      />
    </MorphingMenu>
  ) : null;
  // While a menu is up its trigger is drawn by the morph itself: the real one
  // hides, or the two would show as a doubled shape on the way back.
  return { show, close, element, active: request !== null && !returned };
}

/**
 * Long-press menu on a row. The child render function receives `onLongPress`
 * and `open`, which shows the same items from a tap (a deleted note's row).
 * `surface` is kept for callers; the themed menu does not need it.
 */
export function ContextMenu({
  items,
  title,
  radius: rowRadius = 0,
  style,
  children,
}: {
  items: readonly MenuItem[];
  /** Names the object at the top of the themed menu ("Project brief"). */
  title?: string;
  surface?: string;
  radius?: number;
  style?: StyleProp<ViewStyle>;
  children: (bind: {
    onLongPress?: (event: GestureResponderEvent) => void;
    open: (event?: GestureResponderEvent) => void;
    /** The menu is open: the row stays highlighted under it, as iOS keeps a cell selected. */
    active: boolean;
  }) => ReactElement;
}) {
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  const open = (event?: GestureResponderEvent) => {
    if (!items.length) return;
    const point = event
      ? { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY }
      : undefined;
    measureTrigger(anchor.current, (origin) =>
      menu.show({
        items,
        title,
        origin,
        point,
        originRadius: rowRadius,
        // The row lifts above the dimmed screen, highlighted, as iOS keeps the pressed cell on top.
        lifted: <View style={[{ width: origin.width, height: origin.height }, style]}>{children({ open: () => {}, active: true })}</View>,
      }),
    );
  };
  return (
    <>
      <View ref={anchor} collapsable={false} style={style}>
        {children({
          open,
          active: menu.active,
          onLongPress: (event) => {
            haptics.menu();
            open(event);
          },
        })}
      </View>
      {menu.element}
    </>
  );
}

/**
 * A tap-to-open menu. Default trigger is a 44 pt "…" icon button; pass
 * `children` to use your own trigger content (a value with ⌄, a text button).
 */
export function MenuButton({
  items,
  title,
  label,
  icon = "ellipsis",
  children,
  style,
  disabled,
  radius: triggerRadius = radius.sm,
  hitSlop,
}: {
  items: readonly MenuItem[];
  title?: string;
  /** Accessible name of the trigger ("Note options"). */
  label: string;
  /** Corner radius of a custom trigger's highlight (0 for a full-width row). */
  radius?: number;
  icon?: IconName;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  disabled?: boolean;
  /** Grows a small custom trigger (a 32 pt chip) to a 44 pt target. */
  hitSlop?: Insets;
}) {
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  // The trigger grows into the menu and back, whether it is an icon button or
  // custom content (a value, a chip).
  const open = () =>
    measureTrigger(anchor.current, (origin) =>
      menu.show({
        items,
        title,
        origin,
        originRadius: children ? triggerRadius : undefined,
        // The trigger turns into the menu: an icon button's glyph, or a custom
        // trigger's own content, is redrawn where it sits while the surface grows
        // out of it and back.
        sourceIcon: children ? null : icon,
        source: children,
        // An icon button and most values have no fill: the page shows through them.
        bare: true,
      }),
    );
  return (
    <>
      <View ref={anchor} collapsable={false} style={[style, menu.active && GLASS_HIDDEN]}>
        {children ? (
          <Tap label={label} hint="Opens a menu" onPress={open} disabled={disabled} hitSlop={hitSlop} style={{ borderRadius: triggerRadius }}>
            {children}
          </Tap>
        ) : (
          <IconButton name={icon} label={label} onPress={open} disabled={disabled} />
        )}
      </View>
      {menu.element}
    </>
  );
}

/**
 * A value picker row ("Status   ● To do ⌄"). The whole row is the target, but the
 * menu grows out of the value and returns into it; the row's name never moves.
 * `children` lays out the row and places the value with `value(node)`.
 */
export function ValueMenu({
  items,
  title,
  label,
  disabled,
  style,
  valueStyle,
  children,
}: {
  items: readonly MenuItem[];
  /** Names the choice at the top of the menu (the row's name). */
  title?: string;
  /** Accessible name of the row ("Status: To do"). */
  label: string;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  /** The value slot's own layout in the row (a max width). */
  valueStyle?: StyleProp<ViewStyle>;
  children: (value: (node: ReactNode) => ReactElement) => ReactNode;
}) {
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  // The value as last drawn: the menu redraws it at the origin while it grows out of it.
  const drawn = useRef<ReactNode>(null);
  const open = () =>
    measureTrigger(anchor.current, (origin) =>
      menu.show({
        items,
        title,
        origin,
        source: <View style={{ flexDirection: "row", alignItems: "center" }}>{drawn.current}</View>,
        bare: true,
      }),
    );
  const value = (node: ReactNode) => {
    drawn.current = node;
    return (
      <View
        ref={anchor}
        collapsable={false}
        style={[{ flexDirection: "row", alignItems: "center", flexShrink: 1 }, valueStyle, menu.active && GLASS_HIDDEN]}
      >
        {node}
      </View>
    );
  };
  return (
    <>
      <Tap label={label} hint="Opens a menu" disabled={disabled} onPress={open} style={style}>
        {children(value)}
      </Tap>
      {menu.element}
    </>
  );
}

export type HeaderButton = {
  /** Visible text ("Edit"); icon-only buttons need `label`. */
  title?: string;
  icon?: IconName;
  label?: string;
  onPress: () => void;
  /** The screen's commit ("Done"): drawn semibold. */
  prominent?: boolean;
  disabled?: boolean;
};

/**
 * The header's trailing controls. Render it inside the screen (it configures
 * the screen's header). September headers on both platforms: 44 pt icon
 * buttons, text buttons, and the themed "…" menu.
 */
export function HeaderActions({
  buttons = [],
  menu,
}: {
  buttons?: readonly HeaderButton[];
  menu?: { label: string; items: readonly MenuItem[]; title?: string };
}) {
  return (
    <Stack.Screen
      options={{
        headerRight: () => (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            {buttons.map((button, index) =>
              button.icon ? (
                <IconButton
                  key={button.label ?? index}
                  name={button.icon}
                  label={button.label ?? button.title ?? ""}
                  disabled={button.disabled}
                  onPress={button.onPress}
                />
              ) : (
                <Tap
                  key={button.title ?? index}
                  label={button.title ?? ""}
                  disabled={button.disabled}
                  onPress={button.onPress}
                  hitSlop={8}
                  style={{ paddingHorizontal: space.sm }}
                >
                  <T variant="label" style={button.prominent ? { fontWeight: "600" } : undefined}>
                    {button.title}
                  </T>
                </Tap>
              ),
            )}
            {menu && (
              <MenuButton label={menu.label} title={menu.title} items={menu.items} />
            )}
          </View>
        ),
      }}
    />
  );
}
