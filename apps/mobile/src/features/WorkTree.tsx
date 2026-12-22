// The work tree's rows (model: `workTreeModel.ts`), the desktop's "Worked for" fold at the
// September type scale:
//
//   [🔨] Worked for 2m 4s                     ›     WorkedRow   44 pt target
//    │
//    ╰─ [›] Ran 6 commands · read 1 file            RunRow      chevron turns 90° when open
//         ├─ Read Git history  ›                    ToolChipRow 40 pt line, 44 pt target
//         ├─ Ran [$ cd /home/…]  ›                  command chip: MONO 13, one line
//         ╰─ Thought  ›                             ThoughtRow
//
// Every row draws its own piece of the connector (`TreeRail`), so the tree stays
// whole across virtual rows: ancestors' stems that pass through, then its own
// elbow (a tick that continues, or a rounded corner that ends the level). Lines
// are 1 pt `line`; levels are 22 pt apart and each stem hangs from the centre of
// the 14 pt glyph slot above it.
//
// Motion: only the chevron moves (0° → 90°, `DURATION.state` on EASE_OUT, set
// without animation under Reduce Motion or when a row is remounted). Rows appear
// and leave without layout animation: the list is long and virtual. Opened
// details fade in over 160 ms (`ToolDetails`).
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { toolLine, toolLineCounts, toolTarget } from "../../../../packages/kybern-client/src/toolActivity";
import { basename } from "../../../../packages/kybern-client/src/workRun";
import { displayCommand } from "../../../../packages/kybern-client/src/displayCommand";
import { DURATION, EASE_OUT } from "../components/liquid/motion";
import type { Block } from "../state/transcript";
import { ReplyMarkdown } from "../kui/ReplyMarkdown";
import { uiMessageKey } from "../../../../packages/kybern-client/src/ui/replies.ts";
import { Icon, T, Tap } from "../ui/primitives";
import { radius, useTheme } from "../ui/theme";
import { SignInButton, ToolDetails } from "./WorkRow";
import { railLines, type TreePlace, type TreeRow } from "./workTreeModel";

type ToolBlock = Extract<Block, { kind: "tool" }>;
type AssistantBlock = Extract<Block, { kind: "assistant" }>;

/** Levels sit this far apart. */
export const INDENT = 22;
/** A stem's x inside its level: the centre of the 14 pt glyph slot. */
const STEM_X = 7;
/** A line's visual height; the target grows to 44 with `hitSlop`. */
const LINE = 40;
const ANCHOR = LINE / 2;
const SLOP = { top: 2, bottom: 2 };
/** Ticks stop this short of the row's content. */
const GAP = 4;

function Line({ style }: { style: object }) {
  const { colors } = useTheme();
  return <View pointerEvents="none" style={[{ position: "absolute", backgroundColor: colors.line }, style]} />;
}

/** A row's place on the tree (`railLines`): the stems that pass through it, its own elbow and an open row's stem, then its content one level in. */
export function TreeRail({ place, anchor = ANCHOR, children }: { place: TreePlace & { kind?: string; expanded?: boolean }; anchor?: number; children: ReactNode }) {
  const { colors } = useTheme();
  const { depth } = place;
  const own = (depth - 1) * INDENT + STEM_X;
  const tick = depth * INDENT - GAP - own;
  return (
    <View style={{ paddingStart: depth * INDENT, marginBottom: place.end ? 12 : 0 }}>
      {railLines(place).map((line) => {
        const start = line.level * INDENT + STEM_X;
        if (line.to === "elbow")
          return (
            <View
              key={`elbow:${line.level}`}
              pointerEvents="none"
              style={{
                position: "absolute",
                start,
                top: 0,
                width: tick,
                height: anchor,
                borderStartWidth: 1,
                borderBottomWidth: 1,
                borderBottomStartRadius: 6,
                borderColor: colors.line,
              }}
            />
          );
        // An open row's stem hangs from under its 14 pt glyph.
        return <Line key={`${line.from}:${line.level}`} style={{ start, top: line.from === "glyph" ? ANCHOR + 9 : 0, bottom: 0, width: 1 }} />;
      })}
      {depth > 0 && !place.last && <Line style={{ start: own, top: anchor - 0.5, width: tick, height: 1 }} />}
      {children}
    </View>
  );
}

/** A disclosure chevron: points right when closed, down when open. */
export function Chevron({ open, size = 11 }: { open: boolean; size?: number }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const turn = useSharedValue(open ? 1 : 0);
  useEffect(() => {
    turn.set(reduced ? (open ? 1 : 0) : withTiming(open ? 1 : 0, { duration: DURATION.state, easing: EASE_OUT }));
  }, [open, reduced, turn]);
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.get() * 90}deg` }] }));
  return (
    <Animated.View style={style}>
      <Icon name="chevron.right" size={size} color={colors.muted} />
    </Animated.View>
  );
}

/** "Worked for 2m 4s": a settled turn's folded work. */
export const WorkedRow = memo(function WorkedRow({ row, onToggle }: { row: Extract<TreeRow, { kind: "worked" }>; onToggle: () => void }) {
  const { colors } = useTheme();
  return (
    <TreeRail place={row}>
      <Tap
        label={`${row.expanded ? "Hide" : "Show"} work. ${row.label}${row.failed ? `, ${row.failed}` : ""}`}
        expanded={row.expanded}
        onPress={onToggle}
        hitSlop={SLOP}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: LINE }}
      >
        <View style={{ width: 14, alignItems: "center" }}>
          <Icon name="hammer" size={14} color={colors.secondary} />
        </View>
        <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
          {row.label}
        </T>
        {!!row.failed && (
          <T variant="footnote" tone="negative" numberOfLines={1}>
            {row.failed}
          </T>
        )}
        <Chevron open={row.expanded} />
      </Tap>
    </TreeRail>
  );
});

/** "Ran 6 commands · read 1 file": a run of work between narration, chevron first. */
export const RunRow = memo(function RunRow({ row, onToggle }: { row: Extract<TreeRow, { kind: "run" }>; onToggle: () => void }) {
  const label = row.label || "Used tools";
  return (
    <TreeRail place={row}>
      <Tap
        label={`${row.expanded ? "Hide" : "Show"} steps. ${label}${row.failed ? `, ${row.failed}` : ""}`}
        expanded={row.expanded}
        onPress={onToggle}
        hitSlop={SLOP}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: LINE }}
      >
        <View style={{ width: 14, alignItems: "center" }}>
          <Chevron open={row.expanded} size={12} />
        </View>
        <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
          {label}
        </T>
        {!!row.failed && (
          <T variant="footnote" tone="negative" numberOfLines={1}>
            {`· ${row.failed}`}
          </T>
        )}
      </Tap>
    </TreeRail>
  );
});

/** A command or a query in a small ink well, one line. */
function Chip({ text, mono = false, failed }: { text: string; mono?: boolean; failed: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={{ height: 26, justifyContent: "center", paddingHorizontal: 8, borderRadius: radius.xs, backgroundColor: colors.raised, flexShrink: 1, minWidth: 0 }}>
      <T variant={mono ? "code" : "footnote"} tone={failed ? "negative" : "ink"} numberOfLines={1} ellipsizeMode={mono ? "tail" : "middle"}>
        {text}
      </T>
    </View>
  );
}

const FAILED_VERB: Partial<Record<string, string>> = {
  read: "Failed to read",
  edit: "Failed to edit",
  write: "Failed to write",
  command: "Failed to run",
  search: "Failed to search for",
};

/** One call on the tree: verb, chip, line counts, chevron; what it did opens below. */
export const ToolChipRow = memo(function ToolChipRow({
  block,
  threadId,
  signIn,
  expanded,
  onToggle,
  status = false,
}: {
  block: ToolBlock;
  threadId: string;
  signIn?: Parameters<typeof SignInButton>[0]["signIn"];
  expanded: boolean;
  onToggle: () => void;
  /** A call on the top level, outside any run: its state in the glyph slot a run's chevron uses. */
  status?: boolean;
}) {
  const { colors } = useTheme();
  const view = useMemo(() => {
    const activity = toolLine(block.call, block.complete);
    const target = toolTarget(block.call, activity);
    const counts = block.complete && (activity.kind === "edit" || activity.kind === "write") ? toolLineCounts(block.call) : null;
    const verb = !target
      ? activity.detail
        ? `${activity.verb} ${activity.detail}`
        : activity.verb
      : block.isError
        ? (FAILED_VERB[activity.kind] ?? activity.verb)
        : activity.verb;
    const chip =
      target?.kind === "command"
        ? { text: `$ ${displayCommand(target.command, { max: 240 }).text}`, mono: true }
        : target?.kind === "files"
          ? { text: basename(target.paths[0]!), mono: false, more: target.paths.length - 1 }
          : target?.kind === "query"
            ? { text: target.query, mono: false }
            : null;
    return { verb, chip, counts };
  }, [block.call, block.complete, block.isError]);
  const { verb, chip, counts } = view;
  const spoken = [verb, chip?.text.replace(/^\$ /, "")].filter(Boolean).join(" ");
  return (
    <View>
      <Tap
        label={`${spoken}${block.isError ? ", failed" : block.complete ? "" : ", running"}. ${expanded ? "Hide" : "Show"} details`}
        expanded={expanded}
        onPress={onToggle}
        hitSlop={SLOP}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: LINE }}
      >
        {status && (
          <View style={{ width: 14, alignItems: "center", marginEnd: 2 }}>
            <Icon
              name={block.isError ? "exclamationmark.circle" : block.complete ? "checkmark" : "circle.dotted"}
              size={13}
              color={block.isError ? colors.negative : colors.muted}
            />
          </View>
        )}
        <T variant="footnote" tone={block.isError ? "negative" : "secondary"} numberOfLines={1} style={{ flexShrink: chip ? 0 : 1 }}>
          {verb}
        </T>
        {chip && <Chip text={chip.text} mono={chip.mono} failed={block.isError} />}
        {chip && "more" in chip && !!chip.more && (
          <T variant="footnote" tone="muted">
            {`+${chip.more}`}
          </T>
        )}
        {counts && (counts.additions > 0 || counts.deletions > 0) && (
          <View style={{ flexDirection: "row", gap: 4 }}>
            {counts.additions > 0 && <T variant="footnote" tone="positive">{`+${counts.additions}`}</T>}
            {counts.deletions > 0 && <T variant="footnote" tone="negative">{`−${counts.deletions}`}</T>}
          </View>
        )}
        <View style={{ minWidth: 8 }}>
          <Chevron open={expanded} />
        </View>
      </Tap>
      {signIn && <SignInButton signIn={signIn} threadId={threadId} inset={0} />}
      {expanded && (
        <View style={{ paddingBottom: 8 }}>
          <ToolDetails block={block} threadId={threadId} />
        </View>
      )}
    </View>
  );
});

/** Reasoning on the tree: "Thought" (or "Thinking" while it streams); the text opens below. */
export const ThoughtRow = memo(function ThoughtRow({
  block,
  thinking,
  expanded,
  onToggle,
}: {
  block: AssistantBlock;
  thinking: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const [all, setAll] = useState(false);
  const long = block.thinking.split("\n").length > 12;
  return (
    <View>
      <Tap
        label={`${expanded ? "Hide" : "Show"} reasoning`}
        expanded={expanded}
        onPress={onToggle}
        hitSlop={SLOP}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: LINE, alignSelf: "flex-start" }}
      >
        <T variant="footnote" tone="secondary">
          {thinking ? "Thinking" : "Thought"}
        </T>
        <Chevron open={expanded} />
      </Tap>
      {expanded && (
        <View style={{ paddingBottom: 8 }}>
          <T variant="footnote" tone="secondary" selectable numberOfLines={all ? undefined : 12}>
            {block.thinking}
          </T>
          {!all && long && (
            <Tap label="Show all reasoning" onPress={() => setAll(true)} style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}>
              <T variant="footnote" tone="accent">
                Show all
              </T>
            </Tap>
          )}
        </View>
      )}
    </View>
  );
});

/** Narration between runs, as prose on the tree, with the blocks the agent drew in it. */
export const NarrationRow = memo(function NarrationRow({ block, threadId, active }: { block: AssistantBlock; threadId: string; active: boolean }) {
  return (
    <View style={{ paddingVertical: 6 }}>
      <ReplyMarkdown text={block.text} complete={block.complete} active={active} messageKey={uiMessageKey(block)} threadId={threadId} />
    </View>
  );
});

/** Where the first line of a member's content sits, for its elbow. */
export function memberAnchor(row: Extract<TreeRow, { kind: "member" }>) {
  if (row.part === "text") return 19;
  if (row.block.kind === "runtime_task") return 16;
  return ANCHOR;
}
