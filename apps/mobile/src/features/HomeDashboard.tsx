// Home's dashboard pieces, after Synara's Inbox, in the September content
// language (type scale, colours): the tile grid, the Today recap and the
// projects list. The numbers and sentences come from `homeModel.ts`. Flat and
// opaque on both platforms (tiles are content, not floating chrome, so no
// glass); nothing animates in, since Home opens many times a day.
import { Fragment, type ReactNode } from "react";
import { View } from "react-native";
import { plural } from "../state/format";
import { ageLabel } from "../state/tasksModel";
import { Icon, T, Tap, type IconName } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { radius, space, useTheme } from "../ui/theme";
import { HOME_TILES, tileSpoken, type HomeCounts, type Recap } from "./homeModel";

type TileKey = (typeof HOME_TILES)[number]["key"];

/** Tile height: the icon, then the label and its count, 14 pt inside. */
const TILE_HEIGHT = 84;

/**
 * The 2 × 2 tiles: Activity, Needs you, In progress, Ready for review. A `card`
 * block at radius `lg` with a 20 pt glyph and the label with its count; it
 * presses to 0.97. Needs you tints its glyph only while something waits, Ready
 * for review its check only while something is ready.
 */
export function HomeTiles({ counts, onOpen }: { counts: HomeCounts; onOpen: (key: TileKey) => void }) {
  const { colors } = useTheme();
  const tint: Record<TileKey, string> = {
    activity: colors.ink,
    needs: counts.needs ? colors.accent : colors.secondary,
    running: colors.secondary,
    review: counts.review ? colors.positive : colors.secondary,
  };
  const rows = [HOME_TILES.slice(0, 2), HOME_TILES.slice(2, 4)];
  return (
    <View style={{ gap: 10 }}>
      {rows.map((row, i) => (
        <View key={i} style={{ flexDirection: "row", gap: 10 }}>
          {row.map((tile) => {
            const count = tile.key === "activity" ? null : counts[tile.key];
            return (
              <Tap
                key={tile.key}
                label={tileSpoken(tile.key, count)}
                pressScale={0.97}
                onPress={() => onOpen(tile.key)}
                style={{
                  flex: 1,
                  minHeight: TILE_HEIGHT,
                  justifyContent: "space-between",
                  padding: 14,
                  borderRadius: radius.lg,
                  backgroundColor: colors.card,
                }}
              >
                <Icon name={tile.icon as IconName} size={20} color={tint[tile.key]} />
                <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
                  <T variant="label" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {tile.title}
                  </T>
                  {count != null ? (
                    <T variant="label" tone="muted" style={{ fontWeight: "400", fontVariant: ["tabular-nums"] }}>
                      {count}
                    </T>
                  ) : null}
                </View>
              </Tap>
            );
          })}
        </View>
      ))}
    </View>
  );
}

/**
 * The Today paragraph: `callout` text in `secondary`, its numbers in `ink`
 * semibold, failures in red, the project with a folder and the agent with its
 * mark inline. Spoken as one sentence run.
 */
export function TodayRecap({ recap }: { recap: Recap }) {
  const { colors } = useTheme();
  const strong = { color: colors.ink, fontWeight: "600" as const };
  return (
    <T variant="callout" tone="secondary" accessibilityLabel={recap.spoken} style={{ lineHeight: 25 }}>
      {recap.runs.map((run, i) => (
        <Fragment key={i}>
          {run.kind === "text" ? (
            run.text
          ) : run.kind === "stat" ? (
            <T variant="callout" style={[strong, run.tone === "negative" ? { color: colors.negative } : null, { fontVariant: ["tabular-nums"] }]}>
              {run.text}
            </T>
          ) : run.kind === "project" ? (
            <T variant="callout" style={strong}>
              <InlineMark>
                <Icon name="folder" size={15} color={colors.ink} />
              </InlineMark>
              {` ${run.name}`}
            </T>
          ) : (
            <T variant="callout" style={strong}>
              <InlineMark>
                <ProviderMark kind={run.provider} size={15} />
              </InlineMark>
              {` ${run.name}`}
            </T>
          )}
        </Fragment>
      ))}
    </T>
  );
}

/** A glyph inside a line of text, nudged onto the text's x-height. */
function InlineMark({ children }: { children: ReactNode }) {
  return <View style={{ width: 15, height: 15, transform: [{ translateY: 2 }] }}>{children}</View>;
}

export type HomeProject = { id: string; name: string; group: boolean; threads: number; lastAt: string | null };

/**
 * Projects: one 52 pt row each, folder glyph, the name, and how many threads it
 * has with the age of the latest. The whole row opens the project.
 */
export function HomeProjectRows({ projects, now, onOpen }: { projects: readonly HomeProject[]; now: number; onOpen: (id: string) => void }) {
  const { colors } = useTheme();
  return (
    <View>
      {projects.map((p) => {
        const threads = plural(p.threads, { one: "{n} thread", other: "{n} threads" });
        const age = p.lastAt ? ageLabel(p.lastAt, now) : "";
        return (
          <Tap
            key={p.id}
            label={`${p.name}, ${threads}`}
            feedback="highlight"
            onPress={() => onOpen(p.id)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.md,
              minHeight: 52,
              marginHorizontal: -12,
              paddingHorizontal: 12,
              borderRadius: radius.md,
            }}
          >
            <Icon name={p.group ? "square.stack.3d.up" : "folder"} size={20} color={colors.secondary} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="label" numberOfLines={1}>
                {p.name}
              </T>
              <T variant="caption" tone="secondary" numberOfLines={1}>
                {threads}
              </T>
            </View>
            {age ? (
              <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                {age}
              </T>
            ) : null}
          </Tap>
        );
      })}
    </View>
  );
}
