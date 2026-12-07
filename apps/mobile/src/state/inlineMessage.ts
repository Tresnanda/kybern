import { partToken } from "../../../../packages/kybern-client/src/composerTokens.ts";
import type { ContentPart, SkillInfo } from "./protocol";

export function isInlinePart(part: ContentPart) {
  return (
    part.type === "text" ||
    (part.type !== "thread_reference" && partToken(part) !== null)
  );
}

/** Text and mentions share a native text paragraph; files keep their own tiles. */
export function groupInlineParts(
  entries: { part: ContentPart; index: number }[],
) {
  const groups: { inline: boolean; entries: typeof entries }[] = [];
  for (const entry of entries) {
    const inline = isInlinePart(entry.part);
    const last = groups.at(-1);
    if (inline && last?.inline) last.entries.push(entry);
    else groups.push({ inline, entries: [entry] });
  }
  return groups;
}

/** `@image1` / `@file1` as the composer names a message's attachments. */
const ATTACHMENT_MENTION = /(^|\s)(@(?:image|file)\d+)(?=[\s,.;:!?]|$)/g;

/**
 * The message's text and tokens as runs. With `attachments`, the `@image1` a sent message's text names its attachment
 * by is a token too (the attachment itself is drawn apart).
 */
export function inlineTextRuns(parts: readonly ContentPart[], { attachments = false }: { attachments?: boolean } = {}) {
  const runs: { text: string; highlighted: boolean; part?: ContentPart }[] = [];
  for (const part of parts) {
    const token = partToken(part);
    const text = part.type === "text" ? part.text : token;
    if (!text) continue;
    if (attachments && part.type === "text" && ATTACHMENT_MENTION.test(text)) {
      ATTACHMENT_MENTION.lastIndex = 0;
      let last = 0;
      for (const match of text.matchAll(ATTACHMENT_MENTION)) {
        const start = match.index! + match[1]!.length;
        if (start > last) runs.push({ text: text.slice(last, start), highlighted: false });
        runs.push({ text: match[2]!, highlighted: true });
        last = start + match[2]!.length;
      }
      if (last < text.length) runs.push({ text: text.slice(last), highlighted: false });
      continue;
    }
    ATTACHMENT_MENTION.lastIndex = 0;
    const previous = runs.at(-1);
    // Older clients appended context parts without surrounding text spaces.
    if (
      previous &&
      (previous.highlighted || token !== null) &&
      !/\s$/.test(previous.text) &&
      !/^[\s,.;:!?)}\]]/.test(text) &&
      !/[({\[]$/.test(previous.text)
    )
      runs.push({ text: " ", highlighted: false });
    runs.push(token !== null ? { text, highlighted: true, part } : { text, highlighted: false });
  }
  return runs;
}

/** Keep selected native identities available after the suggestion sheet closes. */
export function inlineTokenSources(parts: readonly ContentPart[]) {
  const mentions = new Set<string>();
  const skills: SkillInfo[] = [];
  for (const part of parts) {
    if (part.type === "file_mention") mentions.add(part.path);
    if (part.type === "skill" || part.type === "mention")
      skills.push({
        name: part.name,
        path: part.path,
        enabled: true,
        scope: part.type === "mention" ? "plugin" : "other",
        ...(part.type === "mention" ? { display_name: part.display_name } : {}),
      });
  }
  return { mentions, skills };
}
