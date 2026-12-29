// What a thread row shows of the conversation: two lines of the latest reply and its pull requests, after Synara's
// list. Pure, so the tests can pin the rules:
//
// - The reply comes from the daemon's `Thread.latest_reply_preview` first, then from the transcript this phone
//   already holds (in memory or on disk, `rowFacts.ts`), else nothing and the row keeps its two-line layout.
// - `stripMarkdownPreview` follows the daemon's rules: no `#`, `*`, backticks, link targets or code bodies, and
//   whitespace collapsed to single spaces, cut at about 240 characters.
// - Pull requests come from the transcript's `pull_request_linked` cards: "#2212" for one, "2" for several.
import type { Block } from "../../../../packages/kybern-client/src/transcript.ts";
import type { Thread } from "../../../../packages/kybern-client/src/types.ts";

/** The longest preview kept, as the daemon sends it. */
export const PREVIEW_MAX = 240;
/** The longest preview a screen reader speaks. */
export const SPOKEN_PREVIEW_MAX = 100;

/** Cut at a word boundary with "…" when longer than `max`. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max * 0.6 ? head.slice(0, space) : head).replace(/[\s.,;:·-]+$/, "")}…`;
}

/** Markdown as one line of plain text for a row: what a reader would see, not how it was written. */
export function stripMarkdownPreview(markdown: string, max = PREVIEW_MAX): string {
  let text = markdown.replace(/\r\n?/g, "\n");
  // Code bodies go entirely: fenced blocks (closed or still open at the end) and indented ones.
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, " ");
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text
    .split("\n")
    .map((line) =>
      line
        // Headings, quotes, list markers and task boxes: the words stay.
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/\s+#+\s*$/, "")
        .replace(/^\s*(?:>\s?)+/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
        // Rules and table separators say nothing.
        .replace(/^\s*(?:[-*_]\s*){3,}$/, "")
        .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-*:?\s*\|?\s*$/, ""),
    )
    .join("\n");
  text = text
    // Images keep their description, links their words; the targets go.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "")
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    // Inline code keeps its text, without the backticks.
    .replace(/(`+)([^`]*?)\1/g, "$2")
    .replace(/`/g, "")
    // HTML tags go; their text stays.
    .replace(/<\/?[A-Za-z][^>]*>/g, " ")
    // Emphasis and strike markers.
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])[*_](?=\S)([^*_\n]*?\S)[*_](?![\w*])/g, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/\*/g, "")
    .replace(/(^|\s)#+(?=\s|$)/g, "$1")
    // Table pipes read as gaps.
    .replace(/\s*\|\s*/g, " ");
  // Escapes keep the character they escape.
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
  return cutText(text.replace(/\s+/g, " ").trim(), max);
}

/** The last completed answer of the thread's own agent, as written (not a helper's). */
export function latestReplyText(blocks: readonly Block[]): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.kind !== "assistant" || !block.complete || !block.text.trim()) continue;
    if (block.origin && block.origin.kind !== "root") continue;
    return block.text;
  }
  return null;
}

/** The pull requests the thread's turns linked, in order, each once. */
export function linkedPullRequests(blocks: readonly Block[]): number[] {
  const seen = new Set<string>();
  const out: number[] = [];
  for (const block of blocks) {
    if (block.kind !== "pull_request") continue;
    const key = `${block.link.owner}/${block.link.repo}#${block.link.number}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(block.link.number);
  }
  return out;
}

/** What a transcript says about its row: the reply already stripped, and its pull requests. */
export interface RowFacts {
  /** The stripped latest reply; null when the transcript has none. */
  reply: string | null;
  prs: number[];
}

export function rowFactsFromBlocks(blocks: readonly Block[]): RowFacts {
  const reply = latestReplyText(blocks);
  return { reply: reply ? stripMarkdownPreview(reply) || null : null, prs: linkedPullRequests(blocks) };
}

export type PreviewSource = "daemon" | "transcript";

/** The row's preview: the daemon's field, then the phone's transcript, else none. */
export function pickPreview(thread: Pick<Thread, "latest_reply_preview">, facts: RowFacts | undefined): { text: string; source: PreviewSource } | null {
  const own = thread.latest_reply_preview?.trim();
  if (own) return { text: own, source: "daemon" };
  if (facts?.reply) return { text: facts.reply, source: "transcript" };
  return null;
}

/** The pull request mark's words: "#2212" for one, "2" for several, none when unknown. */
export function prMarkText(prs: readonly number[] | undefined): string | null {
  if (!prs?.length) return null;
  return prs.length === 1 ? `#${prs[0]}` : String(prs.length);
}

/** The same for a screen reader: "Pull request 2212", "2 pull requests". */
export function prMarkSpoken(prs: readonly number[] | undefined): string | null {
  if (!prs?.length) return null;
  return prs.length === 1 ? `Pull request ${prs[0]}` : `${prs.length} pull requests`;
}

/** A thread with a worktree, or a fork from another machine: the row's branch glyph. In a sandbox the service's tile says where it works. */
export function hasBranchMark(thread: Pick<Thread, "worktree" | "origin" | "sandbox">): boolean {
  return (!!thread.worktree && !thread.sandbox) || thread.origin?.kind.kind === "fork";
}
