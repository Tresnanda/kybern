// Home's overview pieces in the September content language: the status strip
// (four light numerals on one card, read like an instrument panel) and the
// projects as a horizontal row of cards. Counts and strings come from
// `homeModel.ts`. Nothing animates in, since Home opens many times a day.
import { ScrollView, StyleSheet, View } from "react-native";
import { Icon, T, Tap } from "../ui/primitives";
import { GlassSurface } from "../ui/glass";
import { taskColors } from "../ui/TaskGlyphs";
import { radius, space, useTheme } from "../ui/theme";
import { HOME_STRIP, projectState, stripSpoken, type HomeBucket, type HomeCounts, type StripKey } from "./homeModel";

/** The card's inner padding; the pressed highlight inside it is concentric (radius lg − this). */
const STRIP_PAD = 4;

/** Status dots: one hue per column, shared with the project cards. */
function useStatusHues(): Record<HomeBucket | "activity" | "idle", string> {
  const { colors, dark } = useTheme();
  const c = taskColors(dark);
  return { needs: c.urgent, running: c.run, review: c.done, activity: colors.secondary, idle: c.faint };
}

function Dot({ color }: { color: string }) {
  return <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />;
}

/**
 * The status strip: Needs you · Running · To review · Activity, each a 33 pt
 * light numeral over a 13 pt label with its status dot, divided by soft
 * hairlines. One card: Liquid Glass (or blur) on iOS, opaque `surface` on
 * Android. A zero stays in place in `muted`, its dot faint, so the layout
 * never shifts. Each column opens its list.
 */
export function HomeStatusStrip({
  counts,
  activity,
  onOpen,
}: {
  counts: HomeCounts;
  activity: number;
  onOpen: (key: StripKey) => void;
}) {
  const { colors } = useTheme();
  const hues = useStatusHues();
  return (
    <GlassSurface radius={radius.lg} lift="small" style={{ flexDirection: "row", padding: STRIP_PAD }}>
      {HOME_STRIP.map((column, i) => {
        const n = column.key === "activity" ? activity : counts[column.key];
        return (
          <View key={column.key} style={{ flex: 1, flexDirection: "row" }}>
            {i > 0 ? (
              <View
                style={{
                  width: StyleSheet.hairlineWidth,
                  marginVertical: 14,
                  backgroundColor: colors.line,
                  opacity: 0.7,
                }}
              />
            ) : null}
            <Tap
              label={stripSpoken(column.key, n)}
              feedback="highlight"
              onPress={() => onOpen(column.key)}
              style={{
                flex: 1,
                minWidth: 0,
                alignItems: "flex-start",
                justifyContent: "center",
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: radius.lg - STRIP_PAD,
              }}
            >
              <T
                variant="largeTitle"
                tone={n ? "ink" : "muted"}
                numberOfLines={1}
                style={{ fontSize: 33, lineHeight: 38, letterSpacing: -1, fontWeight: "300", fontVariant: ["tabular-nums"] }}
              >
                {n}
              </T>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "stretch" }}>
                <Dot color={n ? hues[column.key] : hues.idle} />
                <T variant="caption" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {column.title}
                </T>
              </View>
            </Tap>
          </View>
        );
      })}
    </GlassSurface>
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
