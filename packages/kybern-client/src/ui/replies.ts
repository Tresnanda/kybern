// Kybern UI: what the transcript says about a block. A reply chip carries its block (`ReplySource`), so an answered block
// reads as answered after a remount, a restart and on another device, with nothing stored beside the conversation.

import type { UserMessage } from "../types.ts";
import { parseReplyMention } from "../userInput.ts";
import type { UiJson, UiNode } from "./contract.ts";

export interface UiAnswer {
  /** What the reader saw: "Chose valibot". */
  label: string;
  text: string;
  value?: unknown;
  /** The `Choice` that replied, when it did so itself. */
  node?: string;
}

/** A block's replies, oldest first, and whether its agent was asked to fix it. */
export interface UiBlockReplies {
  answers: readonly UiAnswer[];
  fixAsked: boolean;
}

/** The transcript blocks this reads: user messages, whatever else the client keeps beside them. */
type TranscriptBlock = { kind: string; message?: Pick<UserMessage, "parts"> };

/** Names a message's blocks: the provider's message id, with the segment when tool calls split the message in several. */
export const uiMessageKey = (block: { messageId: string; segment?: number }): string => (block.segment ? `${block.messageId}#${block.segment}` : block.messageId);
export const uiBlockKey = (messageKey: string, fence: number): string => `${messageKey}:${fence}`;

interface Found extends UiAnswer {
  key: string;
  fix: boolean;
}
const NONE: readonly Found[] = [];
const parsed = new WeakMap<object, readonly Found[]>();

function repliesIn(message: Pick<UserMessage, "parts">): readonly Found[] {
  const known = parsed.get(message.parts);
  if (known) return known;
  const found = message.parts.flatMap((part): Found[] => {
    const payload = part.type === "mention" ? parseReplyMention(part.path) : null;
    const source = payload?.source;
    if (part.type !== "mention" || !payload || typeof source?.message_id !== "string" || !Number.isInteger(source.fence)) return [];
    return [
      {
        key: uiBlockKey(source.message_id, source.fence),
        fix: payload.fix === true,
        label: part.display_name ?? part.name,
        text: payload.text,
        ...(payload.value !== undefined ? { value: payload.value } : {}),
        ...(typeof source.node === "string" ? { node: source.node } : {}),
      },
    ];
  });
  const out = found.length ? found : NONE;
  parsed.set(message.parts, out);
  return out;
}

/**
 * Every answered block of a conversation by `uiBlockKey`. Call the returned function with the transcript's blocks and the
 * messages not in it yet (sending, queued): a block's record keeps its identity until its own replies change, so a
 * streaming reply re-renders no block. One reader per conversation.
 */
export function createUiReplies(): (blocks: readonly TranscriptBlock[], waiting?: readonly Pick<UserMessage, "parts">[]) => ReadonlyMap<string, UiBlockReplies> {
  let previous: ReadonlyMap<string, UiBlockReplies> = new Map();
  let signature: readonly (readonly Found[])[] = [];
  return (blocks, waiting = []) => {
    const all: (readonly Found[])[] = [];
    const add = (message: Pick<UserMessage, "parts"> | undefined) => {
      const found = message ? repliesIn(message) : NONE;
      if (found.length) all.push(found);
    };
    for (const block of blocks) if (block.kind === "user") add(block.message);
    for (const message of waiting) add(message);
    if (all.length === signature.length && all.every((found, i) => found === signature[i])) return previous;
    signature = all;
    const next = new Map<string, { answers: UiAnswer[]; fixAsked: boolean }>();
    for (const { key, fix, ...answer } of all.flat()) {
      const entry = next.get(key) ?? { answers: [], fixAsked: false };
      if (fix) entry.fixAsked = true;
      else entry.answers.push(answer);
      next.set(key, entry);
    }
    previous = new Map([...next].map(([key, entry]) => {
      const old = previous.get(key);
      return [key, old && JSON.stringify(old) === JSON.stringify(entry) ? old : entry] as const;
    }));
    return previous;
  };
}

type Option = { label: string; value: unknown };
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Whether an answer picked `option`. A handler may send more than the option (`{ library: "zod" }`): one of its values counts. */
function picks(answer: UiAnswer, option: Option): boolean {
  if (answer.value === undefined) return answer.text === option.label || answer.label === option.label;
  if (same(answer.value, option.value) || answer.value === option.label) return true;
  const value = answer.value;
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).some((part) => same(part, option.value));
}

/** The option of `Choice` node `id` the reader last chose, by the transcript, or null. */
export function answeredOption<T extends Option>(id: string, options: readonly T[], replies: UiBlockReplies | null | undefined): T | null {
  for (const answer of [...(replies?.answers ?? [])].reverse()) {
    if (answer.node !== undefined && answer.node !== id) continue;
    const option = options.find((candidate) => picks(answer, candidate));
    if (option) return option;
  }
  return null;
}

/** The block's last answer when none of its `Choice`s shows it (a `Button` that replied): the block says so itself. */
export function unshownAnswer(nodes: readonly UiNode[], replies: UiBlockReplies | null | undefined): UiAnswer | null {
  const last = replies?.answers.at(-1);
  if (!last) return null;
  const shown = (list: readonly UiNode[]): boolean =>
    list.some((node) => node.kind === "element" && (node.type === "Choice" && (last.node === undefined || last.node === node.id) && choiceOptions(node.props.options).some((option) => picks(last, option)) || shown(node.children)));
  return shown(nodes) ? null : last;
}

function choiceOptions(value: unknown): Option[] {
  return (Array.isArray(value) ? (value as UiJson[]) : []).flatMap((item): Option[] => {
    if (typeof item === "string" || typeof item === "number") return [{ label: String(item), value: item }];
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const label = String(item.label ?? item.value ?? "");
    return [{ label, value: item.value ?? label }];
  });
}
