// The data behind every action menu. Pure, so the grouping rules are testable and
// shared by the native iOS menus and the themed Android/fallback menu.
import type { ReactNode } from "react";
import type { SFSymbol } from "sf-symbols-typescript";
import type { IconName } from "./icons";

export type MenuItem = {
  title: string;
  icon?: IconName;
  /**
   * A custom 20 pt mark in the icon slot of the themed menu (a space's tile).
   * Native iOS menus can't draw views: they show `nativeIcon` (or `icon`).
   */
  leading?: ReactNode;
  /** The SF Symbol a native iOS menu shows instead of `leading`. */
  nativeIcon?: SFSymbol;
  /** Runs when chosen (Android) or once the menu has closed (iOS), so it can navigate or open a dialog. */
  onPress?: () => void;
  /** Red text and icon. Destructive items are separated from the rest. */
  destructive?: boolean;
  /** Shows a checkmark: the current value of a choice (Status ▸ To do ✓). */
  checked?: boolean;
  disabled?: boolean;
  /** A second line, for a value or a short explanation. */
  subtitle?: string;
  /** A submenu. On iOS a native submenu; elsewhere it replaces the list in place. */
  children?: MenuItem[];
  /** Show `children` as their own section of this menu instead of a submenu. */
  inline?: boolean;
};

/**
 * Splits a menu into sections drawn with a divider between them: each `inline`
 * group is its own section, and a trailing run of destructive items is set apart.
 * Empty sections are dropped.
 */
export function menuSections(items: readonly MenuItem[]): MenuItem[][] {
  return titledMenuSections(items).map((section) => section.items);
}

/** A menu section and the label drawn above it: an `inline` group's title. */
export type MenuSection = { title?: string; items: MenuItem[] };

/** `menuSections` with each inline group's title kept, so the menu can label its sections like the desktop. */
export function titledMenuSections(items: readonly MenuItem[]): MenuSection[] {
  const sections: MenuSection[] = [];
  let current: MenuItem[] = [];
  const flush = (title?: string) => {
    if (current.length) sections.push(title ? { title, items: current } : { items: current });
    current = [];
  };
  let tail = items.length;
  while (tail > 0 && items[tail - 1]!.destructive && !items[tail - 1]!.children) tail--;
  items.forEach((item, index) => {
    if (index === tail && tail > 0) flush();
    if (item.inline && item.children) {
      flush();
      current = [...item.children];
      flush(item.title);
    } else current.push(item);
  });
  flush();
  return sections;
}

/** The items a menu shows at `path` (a list of submenu titles), or null if gone. */
export function menuAt(items: readonly MenuItem[], path: readonly string[]): MenuItem[] | null {
  let level: readonly MenuItem[] = items;
  for (const title of path) {
    const next = level
      .flatMap((item) => (item.inline && item.children ? item.children : [item]))
      .find((item) => item.title === title && item.children);
    if (!next?.children) return null;
    level = next.children;
  }
  return [...level];
}

/** How long a menu takes to fade away after an item is chosen on Android, so the page it opens is never held up. */
export const CHOSEN_EXIT_MS = 100;

/**
 * What choosing an item does to the menu. On Android the action runs at once and the menu fades away
 * in `CHOSEN_EXIT_MS` instead of morphing back into its trigger, so a page the action pushes starts
 * sliding at once (the morph-back kept the UI thread busy for 300–450 ms over it). iOS morphs back
 * and runs the action once the menu is gone, because UIKit can't present a sheet or alert over the
 * menu's Modal. A plain dismiss (tap outside, back) always morphs back.
 */
export function menuChoice(platform: string): { run: "now" | "after-close"; exit: "fade" | "morph" } {
  return platform === "android" ? { run: "now", exit: "fade" } : { run: "after-close", exit: "morph" };
}
