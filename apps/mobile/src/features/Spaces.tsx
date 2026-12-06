// Spaces are the lists' one scope control. The space picker is a glass title
// pill in the header of the Threads inbox, Home and the iPad sidebar:
//
//   ( ■ Work ⌄ )   →   ┌ Spaces ───────────────┐
//                      │ ■ Personal   4 projects│
//                      │ ■ Work     ✓ 7 projects│
//                      │───────────────────────│
//                      │ + New space…           │
//                      │ ▤ Manage spaces…       │
//                      └───────────────────────┘
//
// With one space there is nothing to pick: the title is plain text and New
// space lives in the screen's "…" menu (`useNewSpaceItems`). Switching swaps
// the lists in place without motion; the menu grows out of the pill.
import { router } from "expo-router";
import { useRef, type ReactNode } from "react";
import type { SFSymbol } from "sf-symbols-typescript";
import { spaceInitials } from "../../../../packages/kybern-client/src/spaces";
import { View } from "react-native";
import { count } from "../state/format";
import { currentSpaceId, setCurrentSpace, SPACE_COPY, useSpaces } from "../state/spaces";
import { useLists } from "../state/useLists";
import { MenuButton, useMenuSurface } from "../ui/ActionMenu";
import { GlassPill, GLASS_HIDDEN } from "../ui/glass";
import { measureTrigger } from "../ui/measure";
import type { MenuItem } from "../ui/menuModel";
import { Icon, T } from "../ui/primitives";
import { SpaceTile } from "../ui/SpaceTile";
import { radius, space, useTheme } from "../ui/theme";

/**
 * A native iOS menu can't draw a SpaceTile: the letter in a filled square
 * ("p.square.fill") is the closest system mark, monochrome like its siblings.
 */
function spaceSymbol(name: string): SFSymbol {
  const letter = spaceInitials(name).charAt(0).toLowerCase();
  return (/^[a-z]$/.test(letter) ? `${letter}.square.fill` : "square.fill") as SFSymbol;
}

const NEW_SPACE: MenuItem = { title: SPACE_COPY.newSpaceMenu, icon: "plus", onPress: () => router.push("/space-edit") };
const MANAGE_SPACES: MenuItem = { title: "Manage spaces…", icon: "square.stack.3d.up", onPress: () => router.push("/spaces") };

/**
 * The picker's menu: every space with its tile and project count, the active
 * one checked, then New space and Manage spaces. Empty when the computer has no
 * spaces (an older daemon).
 */
export function useSpaceMenuItems(): MenuItem[] {
  const s = useSpaces();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const { projects } = useLists(null);
  if (s.supported !== true) return [];
  const active = currentSpaceId(s);
  const projectCount = (id: string) => projects.filter((p) => p.space_id === id).length;
  return [
    ...(s.spaces.length > 1
      ? [
          {
            title: "Spaces",
            inline: true,
            children: s.spaces.map<MenuItem>((space) => ({
              title: space.name,
              subtitle: count(projectCount(space.id), "project"),
              leading: <SpaceTile space={space} size={20} />,
              nativeIcon: spaceSymbol(space.name),
              checked: space.id === active,
              onPress: () => setCurrentSpace(space.id),
            })),
          },
        ]
      : []),
    { title: "Manage", inline: true, children: [NEW_SPACE, MANAGE_SPACES] },
  ];
}

/**
 * New space for a screen's "…" menu, only while there is a single space (with
 * two or more the title pill offers it).
 */
export function useNewSpaceItems(): MenuItem[] {
  const s = useSpaces();
  if (s.supported !== true || s.spaces.length > 1) return [];
  return [NEW_SPACE];
}

/** The active space when there is a choice of two or more; null otherwise. */
function usePickableSpace() {
  const s = useSpaces();
  const active = s.spaces.find((x) => x.id === currentSpaceId(s));
  return s.supported === true && s.spaces.length > 1 ? (active ?? null) : null;
}

/** The pill's row: tile, name, ⌄. Also what the menu grows out of. */
function PickerLabel({ name, tile }: { name: string; tile: ReactNode }) {
  const { colors } = useTheme();
  return (
    <>
      {tile}
      <T variant="label" numberOfLines={1} style={{ fontSize: 17, lineHeight: 22, flexShrink: 1 }}>
        {name}
      </T>
      <Icon name="chevron.down" size={11} color={colors.secondary} />
    </>
  );
}

/**
 * A header's centre title. With two or more spaces: a glass pill with the
 * active space's tile and name and a ⌄ that opens the space picker. Otherwise
 * `fallback` (the page's plain title, Home's wordmark).
 */
export function SpaceTitle({ fallback }: { fallback: ReactNode }) {
  const active = usePickableSpace();
  const items = useSpaceMenuItems();
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  if (!active) return <>{fallback}</>;
  const label = <PickerLabel name={active.name} tile={<SpaceTile space={active} size={18} />} />;
  return (
    <>
      {/* The menu redraws the pill's row where it sits while it grows out of it, so the pill steps aside (no fade). */}
      <View ref={anchor} collapsable={false} style={[{ flexShrink: 1, minWidth: 0 }, menu.active && GLASS_HIDDEN]}>
        <GlassPill
          label={`Space: ${active.name}`}
          hint="Switches space"
          style={{ gap: 8, paddingStart: 12, paddingEnd: 14 }}
          onPress={() =>
            measureTrigger(anchor.current, (origin) =>
              menu.show({
                items,
                title: "Spaces",
                origin,
                originRadius: radius.full,
                source: (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 44, paddingStart: 12, paddingEnd: 14 }}>
                    {label}
                  </View>
                ),
              }),
            )
          }
        >
          {label}
        </GlassPill>
      </View>
      {menu.element}
    </>
  );
}

/**
 * A value that opens a menu, drawn like the September Home's project switcher:
 * optional mark, the value as a quiet caption, a small ⌄. No fill. The inbox's
 * project filter, the space chip and the Notes/Tasks project filter share it.
 */
export function ValueCapsule({
  leading,
  label,
  compact = false,
}: {
  leading?: ReactNode;
  label: string;
  compact?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        minHeight: compact ? 36 : 44,
        paddingHorizontal: space.xs,
      }}
    >
      {leading}
      <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </T>
      <Icon name="chevron.down" size={9} color={colors.muted} />
    </View>
  );
}

/**
 * The active space as a quiet chip that opens the same picker, for screens
 * whose header title is their own (Notes, Tasks, Projects). Shown only with two
 * or more spaces unless `always`, which keeps New space and Manage spaces
 * reachable on screens without another way there.
 */
export function SpaceSwitcher({ compact = false, always = false }: { compact?: boolean; always?: boolean }) {
  const s = useSpaces();
  const items = useSpaceMenuItems();
  const active = s.spaces.find((space) => space.id === currentSpaceId(s));
  if (!active || !items.length || (s.spaces.length < 2 && !always)) return null;
  return (
    <MenuButton items={items} title="Spaces" label={`Space: ${active.name}. Switch space`} radius={radius.full}>
      <ValueCapsule
        compact={compact}
        label={active.name}
        leading={<SpaceTile space={active} size={compact ? 16 : 18} />}
      />
    </MenuButton>
  );
}
