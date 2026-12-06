// Home's overview pieces in the September content language: the bento of
// status tiles (light display numerals on flat cards of different sizes, the
// hero first) and the projects as a horizontal row of cards. Counts and strings
// come from `homeModel.ts`. Nothing animates in, since Home opens many times a
// day; counts change in place.
import type { PropsWithChildren, ReactNode } from "react";
import { ScrollView, View } from "react-native";
import { Icon, T, Tap } from "../ui/primitives";
import { GlassSurface } from "../ui/glass";
import { StatusGlyph, taskColors } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { projectState, type HomeBento as Bento, type HomeBucket, type HomeCounts, type HomeTileKey } from "./homeModel";
import { HarnessStack } from "./WorkspaceMenu";

/**
 * One hue per status, shared by the tiles' icons and the project cards' dots:
 * attention, accent, positive; Activity in ink's secondary. `idle` is a zero's
 * muted tone; `faint` an idle project card's dot.
 */
function useStatusHues(): Record<HomeBucket | "activity" | "idle" | "faint", string> {
  const { colors, dark } = useTheme();
  const c = taskColors(dark);
  return { needs: c.urgent, running: colors.accent, review: colors.positive, activity: colors.secondary, idle: colors.muted, faint: c.faint };
}

function Dot({ color }: { color: string }) {
  return <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />;
}

/** The bento's gap, between tiles in both directions. */
const GAP = space.md;
/** A tile's inner padding. */
const PAD = 16;
/** A tile's status icon, top-left. */
const TILE_ICON = 22;

/** The 40 pt light display numeral in the hero. Digits keep one width, so a count changes in place. */
function Numeral({ n }: { n: number }) {
  return (
    <T
      variant="largeTitle"
      tone={n ? "ink" : "muted"}
      numberOfLines={1}
      style={{ fontSize: 40, lineHeight: 44, letterSpacing: -1.2, fontWeight: "300", fontVariant: ["tabular-nums"] }}
    >
      {n}
    </T>
  );
}

/**
 * A tile's top row: its status icon on the leading edge (muted at zero) and,
 * for the agent tiles, the harnesses at work on the trailing edge. The row is
 * the icon's height, so the logos centre on it.
 */
function TileHead({ icon, marks }: { icon: ReactNode; marks?: readonly string[] }) {
  return (
    <View style={{ height: TILE_ICON, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
      {icon}
      {marks?.length ? <HarnessStack marks={marks} /> : null}
    </View>
  );
}

/** "Running 1": the name, then its count in the light weight, like the hero's numeral. Without `n`, the name alone. */
function TileName({ title, n, quiet = n === 0 }: { title: string; n?: number; quiet?: boolean }) {
  return (
    <T variant="label" tone={quiet ? "secondary" : "ink"} numberOfLines={1}>
      {title}
      {n === undefined ? null : (
        <T variant="label" tone={n ? "secondary" : "muted"} style={{ fontWeight: "300", fontVariant: ["tabular-nums"] }}>
          {` ${n}`}
        </T>
      )}
    </T>
  );
}

/**
 * One tile: a flat card (Liquid Glass or blur on iOS, opaque `surface` with a
 * soft shadow on Android) that presses to 0.97 and opens its list.
 */
function Tile({
  label,
  onPress,
  flex,
  children,
}: PropsWithChildren<{ label: string; onPress: () => void; flex?: number }>) {
  return (
    <Tap label={label} pressScale={0.97} onPress={onPress} style={{ flex, alignSelf: "stretch" }}>
      <GlassSurface radius={radius.lg} lift="small" style={{ flex: 1, padding: PAD }}>
        {children}
      </GlassSurface>
    </Tap>
  );
}

/**
 * Home's bento. Every tile leads with a status icon in its colour (muted at
 * zero) on its top-left. The hero, Needs you, is a tall tile: a bell and the
 * waiting harnesses' logos, then its count as a 40 pt light numeral with the
 * name and the newest waiting thread's title under it. Beside it Running
 * (the working glyph and logos) and To review (a check) stack as two small
 * tiles reading "Running 1", and Activity runs the full width underneath with
 * its live line. A zero stays in place ("All clear", "Idle"), so the layout
 * never jumps. Each tile opens its list.
 *
 *   ┌───────────────┐ ┌────────────┐
 *   │ 🔔       ◎◎   │ │ ◐      ◎   │
 *   │               │ │ Running 1  │
 *   │ 3             │ └────────────┘
 *   │ Needs you     │ ┌────────────┐
 *   │ Fix the login │ │ ✓          │
 *   │ redirect      │ │ To review 2│
 *   └───────────────┘ └────────────┘
 *   ┌───────────────────────────────┐
 *   │ ∿ Activity    2 agents · 1 process│
 *   └───────────────────────────────┘
 */
export function HomeBento({ bento, onOpen }: { bento: Bento; onOpen: (key: HomeTileKey) => void }) {
  const hues = useStatusHues();
  const { needs, running, review, activity } = bento;
  const hue = (n: number, on: string) => (n ? on : hues.idle);
  return (
    <View style={{ gap: GAP }}>
      <View style={{ flexDirection: "row", gap: GAP }}>
        <Tile label={needs.spoken} onPress={() => onOpen("needs")} flex={1.2}>
          <TileHead icon={<Icon name="bell" size={TILE_ICON} color={hue(needs.count, hues.needs)} />} marks={needs.marks} />
          <View style={{ flex: 1, minHeight: space.lg }} />
          <Numeral n={needs.count} />
          <TileName title="Needs you" quiet={!needs.count} />
          <T variant="subhead" tone={needs.top ? "secondary" : "muted"} numberOfLines={2} style={{ marginTop: 2 }}>
            {needs.top ?? "All clear"}
          </T>
        </Tile>
        <View style={{ flex: 1, gap: GAP }}>
          <Tile label={running.spoken} onPress={() => onOpen("running")} flex={1}>
            <TileHead
              icon={<StatusGlyph phase="working" size={TILE_ICON} mono={hue(running.count, hues.running)} />}
              marks={running.marks}
            />
            <View style={{ flex: 1, minHeight: space.md }} />
            <TileName title="Running" n={running.count} />
          </Tile>
          <Tile label={review.spoken} onPress={() => onOpen("review")} flex={1}>
            <TileHead icon={<Icon name="checkmark.circle" size={TILE_ICON} color={hue(review.count, hues.review)} />} />
            <View style={{ flex: 1, minHeight: space.md }} />
            <TileName title="To review" n={review.count} />
          </Tile>
        </View>
      </View>
      <Tile label={activity.spoken} onPress={() => onOpen("activity")}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="waveform.path" size={TILE_ICON} color={hue(activity.threads, hues.activity)} />
          <TileName title="Activity" quiet={!activity.threads} />
          <T
            variant="subhead"
            tone={activity.line ? "secondary" : "muted"}
            numberOfLines={1}
            style={{ flex: 1, textAlign: "right", fontVariant: ["tabular-nums"] }}
          >
            {activity.line ?? "Idle"}
          </T>
        </View>
      </Tile>
    </View>
  );
}

export type HomeProject = { id: string; name: string; group: boolean; counts: HomeCounts };

/** A project card's width: two and a bit fit a phone, so the row reads as scrollable. */
const CARD_WIDTH = 148;

/**
 * The space's projects as a horizontal row of `card` blocks: a folder (or the
 * group's stack), the name, and one state line with its dot. Tapping a card
 * makes it the composer's project and focuses the composer; long-press (or the
 * screen reader's action) opens the project page. The row bleeds to the
 * screen edge and starts on the page edge.
 */
export function HomeProjectCards({
  projects,
  selectedId,
  edge,
  onPick,
  onOpen,
}: {
  projects: readonly HomeProject[];
  selectedId: string | undefined;
  /** The page's side padding, so the row starts on the content edge and scrolls to the screen edge. */
  edge: number;
  onPick: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const { colors } = useTheme();
  const hues = useStatusHues();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -edge }}
      contentContainerStyle={{ paddingHorizontal: edge, gap: space.sm }}
    >
      {projects.map((p) => {
        const state = projectState(p.counts);
        const selected = p.id === selectedId;
        return (
          <Tap
            key={p.id}
            label={`${p.name}, ${state.spoken}`}
            hint="Starts the next thread in this project"
            selected={selected}
            pressScale={0.97}
            onPress={() => onPick(p.id)}
            onLongPress={() => onOpen(p.id)}
            actions={[{ name: "open", label: "Open project", onPress: () => onOpen(p.id) }]}
            style={{
              width: CARD_WIDTH,
              minHeight: 96,
              padding: 14,
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: space.md,
              borderRadius: radius.lg,
              backgroundColor: colors.card,
              borderWidth: 1,
              // The composer's project keeps a quiet ink edge; the width never changes.
              borderColor: selected ? colors.ink : "transparent",
            }}
          >
            <Icon name={p.group ? "square.stack.3d.up" : "folder"} size={20} color={colors.secondary} />
            <View style={{ alignSelf: "stretch", gap: 2 }}>
              <T variant="label" numberOfLines={1}>
                {p.name}
              </T>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <Dot color={state.tone === "idle" ? hues.faint : hues[state.tone]} />
                <T variant="caption" tone={state.tone === "idle" ? "muted" : "secondary"} numberOfLines={1} style={{ flexShrink: 1 }}>
                  {state.text}
                </T>
              </View>
            </View>
          </Tap>
        );
      })}
    </ScrollView>
  );
}
