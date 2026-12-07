// Home's bento of status tiles: semibold display numerals on flat cards of
// different sizes, the hero first. Counts and strings come from
// `homeModel.ts`. Nothing animates in, since Home opens many times a
// day; counts change in place.
import type { PropsWithChildren, ReactNode } from "react";
import { View } from "react-native";
import { Icon, T, Tap } from "../ui/primitives";
import { GlassSurface } from "../ui/glass";
import { StatusGlyph, taskColors } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import type { HomeBento as Bento, HomeBucket, HomeTileKey } from "./homeModel";
import { HarnessStack } from "./WorkspaceMenu";

/**
 * One hue per status for the tiles' icons: attention, accent, positive;
 * Activity in ink's secondary. `idle` is a zero's muted tone.
 */
function useStatusHues(): Record<HomeBucket | "activity" | "idle", string> {
  const { colors, dark } = useTheme();
  const c = taskColors(dark);
  return { needs: c.urgent, running: colors.accent, review: colors.positive, activity: colors.secondary, idle: colors.muted };
}

/** The bento's gap, between tiles in both directions. */
const GAP = space.md;
/** A tile's inner padding. */
const PAD = 16;
/** A tile's status icon, top-left. */
const TILE_ICON = 22;

/**
 * The hero's numeral: the large title's size in semibold, one step under the
 * bold greeting, so the page keeps one top heading and the count reads as
 * data. (September's 40 pt light numeral fought the bold headings: two
 * display styles on one screen.) Digits keep one width, so a count changes in
 * place.
 */
function Numeral({ n }: { n: number }) {
  return (
    <T variant="largeTitle" tone={n ? "ink" : "muted"} numberOfLines={1} style={{ fontWeight: "600", fontVariant: ["tabular-nums"] }}>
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

/** "Running 1": the name, then its count in the muted tabular count style. Without `n`, the name alone. */
function TileName({ title, n, quiet = n === 0 }: { title: string; n?: number; quiet?: boolean }) {
  return (
    <T variant="label" tone={quiet ? "secondary" : "ink"} numberOfLines={1}>
      {title}
      {n === undefined ? null : (
        <T variant="label" tone={n ? "secondary" : "muted"} style={{ fontWeight: "400", fontVariant: ["tabular-nums"] }}>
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
 * waiting harnesses' logos, then its count as a 34 pt semibold numeral with the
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
