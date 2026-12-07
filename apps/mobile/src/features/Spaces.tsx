// Spaces are the lists' one scope control. The space picker is a glass title
// pill in the header of the Threads inbox, Home and the iPad sidebar:
//
//   ( ▦ All spaces ⌄ ) → ┌ Spaces ─────────────────┐
//                        │ ▦ All spaces ✓ 11 projects│
//                        │ ■ Personal     4 projects │
//                        │ ■ Work         7 projects │
//                        │─────────────────────────│
//                        │ + New space…             │
//                        │ ▤ Manage spaces…         │
//                        └─────────────────────────┘
//
// All spaces is the default: every project's threads, notes and tasks. The
// choice is remembered per computer (`state/spaces.ts`); a space that no longer
// exists falls back to All spaces. With one space there is nothing to pick: the
// title is plain text and New space lives in the screen's "…" menu
// (`useNewSpaceItems`). Switching swaps the lists in place without motion; the
// menu grows out of the pill.
import { router } from "expo-router";
import { useRef, type ReactNode } from "react";
import type { SFSymbol } from "sf-symbols-typescript";
import { spaceInitials } from "../../../../packages/kybern-client/src/spaces";
import { View } from "react-native";
import { count } from "../state/format";
import { ALL_SPACES, currentSpaceId, setCurrentSpace, SPACE_COPY, useSpaces } from "../state/spaces";
import { isFreeChatProject, type Space } from "../state/protocol";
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

/** The mark of All spaces: a grid where a space has its tile. */
export function AllSpacesMark({ size }: { size: number }) {
  const { colors } = useTheme();
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Icon name="square.grid.2x2" size={size - 2} color={colors.secondary} />
    </View>
  );
}

export const ALL_SPACES_TITLE = "All spaces";

const NEW_SPACE: MenuItem = { title: SPACE_COPY.newSpaceMenu, icon: "plus", onPress: () => router.push("/space-edit") };
const MANAGE_SPACES: MenuItem = { title: "Manage spaces…", icon: "square.stack.3d.up", onPress: () => router.push("/spaces") };

/**
 * The picker's menu: All spaces, then every space with its tile and project
 * count, the active one checked, then New space and Manage spaces. Empty when
 * the computer has no spaces (an older daemon).
 */
export function useSpaceMenuItems(): MenuItem[] {
  const s = useSpaces();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const { projects } = useLists(null);
  if (s.supported !== true) return [];
  const active = currentSpaceId(s);
  const projectCount = (id: string) => projects.filter((p) => p.space_id === id).length;
  const all = projects.filter((p) => !isFreeChatProject(p.id)).length;
  return [
    ...(s.spaces.length > 1
      ? [
          {
            title: "Spaces",
            inline: true,
            children: [
              {
                title: ALL_SPACES_TITLE,
                subtitle: count(all, "project"),
                leading: <AllSpacesMark size={20} />,
                nativeIcon: "square.grid.2x2" as SFSymbol,
                checked: active === null,
                onPress: () => setCurrentSpace(ALL_SPACES),
              },
              ...s.spaces.map<MenuItem>((space) => ({
              title: space.name,
              subtitle: count(projectCount(space.id), "project"),
              leading: <SpaceTile space={space} size={20} />,
              nativeIcon: spaceSymbol(space.name),
              checked: space.id === active,
              onPress: () => setCurrentSpace(space.id),
            })),
            ],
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

/** With a choice of two or more spaces, what is shown: one space, or null for All spaces. Undefined otherwise. */
function usePickableSpace(): { space: Space | null } | undefined {
  const s = useSpaces();
  if (s.supported !== true || s.spaces.length < 2) return undefined;
  return { space: s.spaces.find((x) => x.id === currentSpaceId(s)) ?? null };
}

/** A space's name and tile, or All spaces and its grid. */
function shown(space: Space | null, size: number) {
  return space
    ? { name: space.name, tile: <SpaceTile space={space} size={size} /> }
    : { name: ALL_SPACES_TITLE, tile: <AllSpacesMark size={size} /> };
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
 * active space's tile and name (or All spaces) and a ⌄ that opens the space
 * picker. Otherwise `fallback` (the page's plain title, Home's wordmark).
 */
export function SpaceTitle({ fallback }: { fallback: ReactNode }) {
  const pickable = usePickableSpace();
  const items = useSpaceMenuItems();
  const anchor = useRef<View>(null);
  const menu = useMenuSurface();
  if (!pickable) return <>{fallback}</>;
  const active = shown(pickable.space, 18);
  const label = <PickerLabel name={active.name} tile={active.tile} />;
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
 * A value that opens a menu: optional mark, the value as a 15 pt medium ink
 * label, a small ⌄. No fill; the chevron marks it as a control, so it never
 * reads as one of the bold section headers under it. The inbox's project
 * filter, the space chip and the Notes/Tasks project filter share it.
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
      <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </T>
      <Icon name="chevron.down" size={10} color={colors.secondary} />
    </View>
  );
}

/**
 * The active space (or All spaces) as a quiet chip that opens the same picker,
 * for screens whose header title is their own (Notes, Tasks, Projects). Shown
 * only with two or more spaces unless `always`, which keeps New space and
 * Manage spaces reachable on screens without another way there; a lone space is
 * named, as before All spaces.
 */
export function SpaceSwitcher({ compact = false, always = false }: { compact?: boolean; always?: boolean }) {
  const s = useSpaces();
  const items = useSpaceMenuItems();
  if (!items.length || !s.spaces.length || (s.spaces.length < 2 && !always)) return null;
  const space = s.spaces.length < 2 ? s.spaces[0]! : (s.spaces.find((x) => x.id === currentSpaceId(s)) ?? null);
  const active = shown(space, compact ? 16 : 18);
  return (
    <MenuButton items={items} title="Spaces" label={`Space: ${active.name}. Switch space`} radius={radius.full}>
      <ValueCapsule compact={compact} label={active.name} leading={active.tile} />
    </MenuButton>
  );
}
