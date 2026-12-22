// What the open conversation says about a block (`packages/kybern-client/src/ui/replies.ts`): its answers, from the
// transcript, the queue and a send on its way. An answer shows the moment it is given, on every device and after a
// restart, and goes again when it could not be sent or was taken out of the queue.
import { useSyncExternalStore } from "react";
import type { Block } from "../../../../packages/kybern-client/src/transcript.ts";
import type { ContentPart, UserMessage } from "../../../../packages/kybern-client/src/types.ts";
import { createUiReplies, uiBlockKey, type UiBlockReplies } from "../../../../packages/kybern-client/src/ui/replies.ts";
import type { ReplySource } from "../../../../packages/kybern-client/src/userInput.ts";
import { sendFollowUp } from "../state/followUp";
import { useApp, useThreadValue } from "../state/runtime";

type Message = Pick<UserMessage, "parts">;
const NONE: readonly Message[] = [];
const sending = new Map<string, readonly Message[]>();
const listeners = new Set<() => void>();
function setSending(threadId: string, change: (list: readonly Message[]) => readonly Message[]) {
  const next = change(sending.get(threadId) ?? NONE);
  if (next.length) sending.set(threadId, next);
  else sending.delete(threadId);
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Sends a block's reply; it counts as given until the thread holds it, or the send fails. `accepted`: it was taken. */
export async function sendReply(threadId: string, parts: ContentPart[], accepted?: () => void) {
  const message: Message = { parts };
  setSending(threadId, (list) => [...list, message]);
  let read = true;
  try {
    read = await sendFollowUp(threadId, parts, accepted);
  } finally {
    // Taken, but the conversation could not be read again: the reply stays given until its message arrives.
    if (read) setSending(threadId, (list) => list.filter((item) => item !== message));
  }
}

const KEPT = 16;
type Reader = { read: ReturnType<typeof createUiReplies>; inputs: readonly unknown[]; last: ReadonlyMap<string, UiBlockReplies> };
const readers = new Map<string, Reader>();
/** Every block of a thread shares one reading per change of the conversation. */
function repliesOf(threadId: string, blocks: readonly Block[], waiting: readonly Message[], queue: readonly { thread_id: string; message: Message }[]) {
  let reader = readers.get(threadId);
  if (!reader) {
    if (readers.size >= KEPT) readers.delete(readers.keys().next().value!);
    readers.set(threadId, (reader = { read: createUiReplies(), inputs: [], last: new Map() }));
  }
  const inputs = [blocks, waiting, queue];
  if (inputs.some((input, i) => input !== reader.inputs[i])) {
    reader.inputs = inputs;
    reader.last = reader.read(blocks, [...waiting, ...queue.flatMap((item) => (item.thread_id === threadId ? [item.message] : []))]);
  }
  return reader.last;
}

/** The block's record keeps its identity until its own replies change, so a streaming reply redraws no other block. */
export function useBlockReplies(threadId: string, source: ReplySource): UiBlockReplies | null {
  const { queue } = useApp();
  const waiting = useSyncExternalStore(subscribe, () => sending.get(threadId) ?? NONE);
  return useThreadValue(threadId, (thread) => repliesOf(threadId, thread.blocks, waiting, queue).get(uiBlockKey(source.message_id, source.fence)) ?? null);
}
