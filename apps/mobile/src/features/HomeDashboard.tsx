// Home's overview pieces in the September content language: the bento of
// status tiles (light display numerals on flat cards of different sizes, the
// hero first) and the projects as a horizontal row of cards. Counts and strings
// come from `homeModel.ts`. Nothing animates in, since Home opens many times a
// day; counts change in place.
import type { PropsWithChildren } from "react";
import { ScrollView, View } from "react-native";
import { Icon, T, Tap } from "../ui/primitives";
import { GlassSurface } from "../ui/glass";
import { taskColors } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { projectState, type HomeBento as Bento, type HomeBucket, type HomeCounts, type HomeTileKey } from "./homeModel";
import { HarnessStack } from "./WorkspaceMenu";

/** Status dots: one hue per tile, shared with the project cards. */
function useStatusHues(): Record<HomeBucket | "activity" | "idle", string> {
  const { colors, dark } = useTheme();
  const c = taskColors(dark);
  return { needs: c.urgent, running: c.run, review: c.done, activity: colors.secondary, idle: c.faint };
}

function Dot({ color }: { color: string }) {
  return <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />;
}

/** The bento's gap, between tiles in both directions. */
const GAP = space.md;
/** A tile's inner padding. */
const PAD = 16;

/** A light display numeral: 40 pt in the hero, 28 in the small tiles. Digits keep one width, so a count changes in place. */
function Numeral({ n, hero = false }: { n: number; hero?: boolean }) {
  return (
    <T
      variant="largeTitle"
      tone={n ? "ink" : "muted"}
      numberOfLines={1}
      style={[
        hero
          ? { fontSize: 40, lineHeight: 44, letterSpacing: -1.2 }
          : { fontSize: 28, lineHeight: 32, letterSpacing: -0.6 },
        { fontWeight: "300", fontVariant: ["tabular-nums"] },
      ]}
    >
      {n}
    </T>
  );
}

/** A tile's name with its status dot; the dot goes faint at zero. */
function TileName({ title, hue }: { title: string; hue: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Dot color={hue} />
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {title}
      </T>
    </View>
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
 * Home's bento. The hero, Needs you, is a tall tile: its count as a 40 pt light
 * numeral, the waiting harnesses' logos, and the newest waiting thread's title.
 * Beside it Running (count and logos) and To review stack as two small tiles,
 * and Activity runs the full width underneath with its live line. A zero stays
 * in place, muted with a faint dot ("All clear", "Idle"), so the layout never
 * jumps. Each tile opens its list.
 *
 *   ┌───────────────┐ ┌────────────┐
 *   │ 3        ◎◎   │ │ 1      ◎   │
 *   │               │ │ • Running  │
 *   │ • Needs you   │ └────────────┘
 *   │ Fix the login │ ┌────────────┐
 *   │ redirect      │ │ 2          │
 *   └───────────────┘ │ • To review│
 *                     └────────────┘
 *   ┌───────────────────────────────┐
 *   │ • Activity  2 agents · 1 process│
 *   └───────────────────────────────┘
 */
export function HomeBento({ bento, onOpen }: { bento: Bento; onOpen: (key: HomeTileKey) => void }) {
  const hues = useStatusHues();
  const { needs, running, review, activity } = bento;
  return (
    <View style={{ gap: GAP }}>
      <View style={{ flexDirection: "row", gap: GAP }}>
        <Tile label={needs.spoken} onPress={() => onOpen("needs")} flex={1.2}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space.sm }}>
            <Numeral n={needs.count} hero />
            {needs.marks.length ? (
              <View style={{ paddingTop: 6 }}>
                <HarnessStack marks={needs.marks} />
              </View>
            ) : null}
          </View>
          <View style={{ flex: 1, minHeight: space.md }} />
          <TileName title="Needs you" hue={needs.count ? hues.needs : hues.idle} />
          <T
            variant={needs.top ? "label" : "subhead"}
            tone={needs.top ? "ink" : "muted"}
            numberOfLines={2}
            style={{ marginTop: 2 }}
          >
            {needs.top ?? "All clear"}
          </T>
        </Tile>
        <View style={{ flex: 1, gap: GAP }}>
          <Tile label={running.spoken} onPress={() => onOpen("running")} flex={1}>
            <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space.xs }}>
              <Numeral n={running.count} />
              {running.marks.length ? (
                <View style={{ paddingTop: 4 }}>
                  <HarnessStack marks={running.marks} />
                </View>
              ) : null}
            </View>
            <View style={{ flex: 1, minHeight: space.xs }} />
            <TileName title="Running" hue={running.count ? hues.running : hues.idle} />
          </Tile>
          <Tile label={review.spoken} onPress={() => onOpen("review")} flex={1}>
            <Numeral n={review.count} />
            <View style={{ flex: 1, minHeight: space.xs }} />
            <TileName title="To review" hue={review.count ? hues.review : hues.idle} />
          </Tile>
        </View>
      </View>
      <Tile label={activity.spoken} onPress={() => onOpen("activity")}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
          <TileName title="Activity" hue={activity.line ? hues.activity : hues.idle} />
          <T
            variant="subhead"
            tone={activity.line ? "ink" : "muted"}
            numberOfLines={1}
            style={{ flexShrink: 1, textAlign: "right", fontVariant: ["tabular-nums"] }}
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
                <Dot color={hues[state.tone]} />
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
