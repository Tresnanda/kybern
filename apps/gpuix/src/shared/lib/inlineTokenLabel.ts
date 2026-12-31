// Display text for inline tokens, shared by sent messages and the composer.

import { parseComposerChip, parseKybernMention, TOOL_MENTION_PREFIX } from "./userInput.ts"

export type InlineTokenKind = "skill" | "plugin" | "computer" | "thread" | "note" | "task" | "file" | "attachment" | "secret" | "anchor" | "tool"

/** The chip kind for a `mention` part's path: `@Computer`, another Kybern tool, a note or task, or a plugin. */
export function mentionTokenKind(path: string): "computer" | "note" | "task" | "plugin" | "secret" | "anchor" | "tool" {
  if (path.startsWith(TOOL_MENTION_PREFIX)) return "tool"
  return parseKybernMention(path)?.kind ?? parseComposerChip(path)?.kind ?? "plugin"
}

/** `@"Title · Project"` → `Title · Project`; `@notes.md` → `notes.md`; `$animate` → `animate`. */
export function inlineTokenLabel(kind: InlineTokenKind, text: string): string {
  const body = text.slice(1)
  if ((kind === "thread" || kind === "note" || kind === "task" || kind === "anchor" || kind === "tool") && body.startsWith('"')) {
    try {
      return JSON.parse(body) as string
    } catch {
      return body.replace(/^"|"$/g, "")
    }
  }
  return body
}
