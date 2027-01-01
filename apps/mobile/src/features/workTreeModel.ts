// The work tree model: a turn's folded work drawn like the desktop's (`apps/gpuix/src/transcript/Turn.tsx`,
// `WorkRun.tsx`, grouping from `apps/gpuix/src/shared/lib/workChunks.ts` `chunkRuns`):
//
//   🔨 Worked for 2m 4s                      ⌄   "worked"  (a settled turn's fold)
//   └─ ⌄ Ran 6 commands · read 1 file             "run"     every stretch of work between two
//      ├─ Read Git history ›                      "member"  pieces of narration, one summary line
//      ├─ Ran [$ cd /home/…]  ›                             (words: the shared `runSummary`)
//      └─ Thought ›
//   └─ Narration between the runs                 "member"  (text part)
//
// A live turn's folded runs ("Ran 3 commands") are "run" rows at the top level with their members below.
// A call that stands alone outside a fold (in flight, failed, or a single step) is a top-level "member", so it
// draws with the same verb + chip as the steps inside a run.
// Pure: a pass over the rows `createTurnRows` (state/turnRows.ts) already projects, so the virtual list keeps
// one row per line, stable keys, and nothing mounted for a closed group. Each row carries its place on the
// tree (`stems`, `last`) so it draws its own piece of the connector.
import { runSummary } from "../../../../packages/kybern-client/src/workRun.ts";
import type { Block } from "../../../../packages/kybern-client/src/transcript.ts";
import type { LoginRecipe } from "../../../../packages/kybern-client/src/loginRecipes.ts";
import { launchesAgent, orchestrationRow, workDuration, type TurnRow } from "../state/turnRows.ts";

type BlockRow = Extract<TurnRow, { kind: "block" }>;

/** Where a row hangs on the tree: `depth` levels in, ancestors' stems that pass through it, whether it ends its level. */
export type TreePlace = {
  depth: number;
  /** One per ancestor level (1 … depth − 1): that level's stem continues past this row. */
  stems: readonly boolean[];
  /** The last row of its level: its elbow ends the stem. */
  last: boolean;
  /** The final row of the whole tree: spacing after it, none inside. */
  end: boolean;
};

/**
 * One vertical line a row draws, at `level`'s stem (level 0 is the top level's glyph slot). It starts at the row's
 * top or under its glyph and ends at the row's bottom or at its elbow, where a last child turns into its content.
 */
export type RailLine = { level: number; from: "top" | "glyph"; to: "bottom" | "elbow" };

/**
 * The vertical lines of a row: ancestors' stems that pass through, its own stem (through, or an elbow if it is
 * the last of its level), and the stem an open row hangs from its own glyph for its children. Every line that
 * reaches a row's bottom is met at the top of the next row, so no piece of the tree floats free.
 */
export function railLines(row: TreePlace & { kind?: string; expanded?: boolean }): RailLine[] {
  const lines: RailLine[] = [];
  row.stems.forEach((on, level) => on && lines.push({ level, from: "top", to: "bottom" }));
  if (row.depth > 0) lines.push({ level: row.depth - 1, from: "top", to: row.last ? "elbow" : "bottom" });
  if ((row.kind === "worked" || row.kind === "run") && row.expanded) lines.push({ level: row.depth, from: "glyph", to: "bottom" });
  return lines;
}

export type TreeRow =
  | ({
      /** A settled turn's fold: "Worked for 2m 4s". Toggles `turnId`. */
      kind: "worked";
      key: string;
      turnId: string;
      label: string;
      failed: string | null;
      expanded: boolean;
    } & TreePlace)
  | ({
      /** A run of work between narration: "Ran 6 commands · read 1 file". Toggles `toggle`. */
      kind: "run";
      key: string;
      toggle: string;
      label: string;
      failed: string | null;
      expanded: boolean;
    } & TreePlace)
  | ({
      /** One step: a tool call, a process, reasoning ("thought") or narration ("text"). */
      kind: "member";
      key: string;
      block: Block;
      part: "block" | "thought" | "text";
      thinking: boolean;
      signIn?: LoginRecipe;
    } & TreePlace);

export type ThreadRow = TurnRow | TreeRow;

/** The expansion key of a run inside a settled turn; it starts with the turn id, so the turn's rows re-project. */
export const runKey = (turnId: string, first: Block) => `${turnId}:tree:${first.id}`;

type Member = { row: BlockRow; part: "block" | "thought" | "text" };
type Chunk = { kind: "run"; members: Member[] } | { kind: "single"; member: Member };

/** `chunkRuns` for folded work: runs of calls, processes and reasoning; narration and the rest stand alone. */
export function chunkFolded(rows: readonly BlockRow[]): Chunk[] {
  const chunks: Chunk[] = [];
  let run: Member[] = [];
  const flush = () => {
    // Nothing but reasoning: its "Thought" row opens to the text by itself, with no run around it.
    if (run.every((member) => member.row.block.kind === "assistant")) chunks.push(...run.map((member) => ({ kind: "single" as const, member })));
    else chunks.push({ kind: "run", members: run });
    run = [];
  };
  for (const row of rows) {
    const block = row.block;
    if (block.kind === "assistant") {
      const text = !!block.text.trim();
      if (block.thinking.trim()) run.push({ row, part: text ? "thought" : "block" });
      if (text) {
        flush();
        chunks.push({ kind: "single", member: { row, part: "text" } });
      }
      continue;
    }
    if (block.kind === "tool" || block.kind === "runtime_task") {
      run.push({ row, part: "block" });
      continue;
    }
    flush();
    chunks.push({ kind: "single", member: { row, part: "block" } });
  }
  flush();
  return chunks;
}

const memberKey = (member: Member) => (member.part === "block" ? member.row.key : `${member.row.key}:${member.part}`);
const asMember = (member: Member, place: TreePlace): TreeRow => ({
  kind: "member",
  key: memberKey(member),
  block: member.row.block,
  part: member.part,
  thinking: member.row.thinking,
  ...(member.row.signIn ? { signIn: member.row.signIn } : {}),
  ...place,
});
const blocksOf = (members: readonly Member[]) => members.map((member) => member.row.block);
const reasoningOnly = (block: Block) => block.kind === "assistant" && !block.text.trim();

/** Rows of one fold, before `end` is set on the last. */
function project(head: Extract<TurnRow, { kind: "work" }>, nested: readonly BlockRow[], end: BlockRow | undefined, expanded: ReadonlySet<string>): TreeRow[] {
  const out: TreeRow[] = [];
  const settled = head.key.endsWith(":work");
  if (!settled) {
    // A live turn's run: the summary at the top level, its steps one level in.
    out.push({ kind: "run", key: head.key, toggle: head.turnId, label: head.label, failed: head.failed, expanded: head.expanded, depth: 0, stems: [], last: true, end: false });
    if (head.expanded)
      nested.forEach((row, i) =>
        out.push(asMember({ row, part: "block" }, { depth: 1, stems: [], last: i === nested.length - 1, end: false })),
      );
    return out;
  }
  const duration = end?.block.kind === "turn_end" ? end.block.durationMs : null;
  out.push({
    kind: "worked",
    key: head.key,
    turnId: head.turnId,
    label: duration != null ? `Worked for ${workDuration(duration)}` : head.label,
    failed: head.failed,
    expanded: head.expanded,
    depth: 0,
    stems: [],
    last: true,
    end: false,
  });
  if (!head.expanded) return out;
  const chunks = chunkFolded(nested);
  chunks.forEach((chunk, i) => {
    const last = i === chunks.length - 1;
    if (chunk.kind === "single") {
      out.push(asMember(chunk.member, { depth: 1, stems: [], last, end: false }));
      return;
    }
    const blocks = blocksOf(chunk.members);
    const toggle = runKey(head.turnId, blocks[0]!);
    const open = expanded.has(toggle);
    const summary = runSummary(blocks);
    out.push({ kind: "run", key: toggle, toggle, label: summary.label, failed: summary.failed, expanded: open, depth: 1, stems: [], last, end: false });
    if (open)
      chunk.members.forEach((member, j) =>
        out.push(asMember(member, { depth: 2, stems: [!last], last: j === chunk.members.length - 1, end: false })),
      );
  });
  return out;
}

/** A tool call outside any fold that has no row of its own (delegations, messages, agent launches do). */
const lone = (row: TurnRow): row is BlockRow =>
  row.kind === "block" && !row.nested && row.block.kind === "tool" && !orchestrationRow(row.block) && !launchesAgent(row.block);

/**
 * Turns the work rows of `createTurnRows` into tree rows; every other row passes through unchanged. A fold
 * whose inputs did not change returns the same row objects, so settled rows keep their identity.
 */
export function createWorkTree() {
  type Entry = { inputs: readonly unknown[]; rows: TreeRow[] };
  let cache = new Map<string, Entry>();
  return (rows: readonly TurnRow[], expanded: ReadonlySet<string>): ThreadRow[] => {
    const next = new Map<string, Entry>();
    const out: ThreadRow[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (lone(row)) {
        // Spacing after the last of consecutive lone calls only, like the steps of a run.
        const end = !(i + 1 < rows.length && lone(rows[i + 1]!));
        // A live turn's block rows are new each pass; the member keeps its identity while its block does.
        const inputs = [row.block, row.thinking, row.signIn, end];
        const previous = cache.get(row.key);
        const same = previous && previous.inputs.every((value, k) => value === inputs[k]);
        const projected = same ? previous.rows : [asMember({ row, part: "block" }, { depth: 0, stems: [], last: true, end })];
        next.set(row.key, { inputs, rows: projected });
        out.push(...projected);
        continue;
      }
      if (row.kind !== "work") {
        out.push(row);
        continue;
      }
      const nested: BlockRow[] = [];
      while (i + 1 < rows.length) {
        const following = rows[i + 1]!;
        if (following.kind !== "block" || !following.nested) break;
        nested.push(following);
        i++;
      }
      const end = row.key.endsWith(":work")
        ? (rows.slice(i + 1).find((later) => later.kind === "block" && later.block.kind === "turn_end" && later.key.startsWith(`${row.turnId}:`)) as BlockRow | undefined)
        : undefined;
      const open = [...expanded].filter((key) => key.startsWith(`${row.turnId}:tree:`)).sort().join("|");
      const inputs = [row, end, open, ...nested];
      const previous = cache.get(row.key);
      const same = previous && previous.inputs.length === inputs.length && previous.inputs.every((value, k) => value === inputs[k]);
      let projected: TreeRow[];
      if (same) projected = previous.rows;
      else {
        projected = project(row, nested, end, expanded);
        const tail = projected.length - 1;
        projected[tail] = { ...projected[tail]!, end: true };
      }
      next.set(row.key, { inputs, rows: projected });
      out.push(...projected);
    }
    cache = next;
    return out;
  };
}

/** A member that is reasoning alone draws as "Thought". */
export const isThought = (row: Extract<TreeRow, { kind: "member" }>) =>
  row.part === "thought" || (row.part === "block" && reasoningOnly(row.block));
