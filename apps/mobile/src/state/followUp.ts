// A message the transcript sends on the reader's behalf (a sign-in chip, "Reply in chat",
// "Change answer"): queued behind a running turn, otherwise sent as the next turn.
import { randomUUID } from "expo-crypto";
import type { ContentPart } from "../../../../packages/kybern-client/src/types";
import { knownThread, loadThread, refresh, rpc, threadMachine } from "./runtime";

/**
 * Rejects only when the message was not taken; `accepted` runs the moment it was. Resolves with whether the phone has read
 * the conversation again since: a failed read is no failed send, the message arrives with the next events.
 */
export async function sendFollowUp(threadId: string, text: string | ContentPart[], accepted?: () => void): Promise<boolean> {
  const thread = knownThread(threadId);
  const message = { parts: typeof text === "string" ? [{ type: "text" as const, text }] : text };
  const queued = thread?.status === "running" || thread?.status === "awaiting-approval";
  if (queued) await rpc("queue.add", { thread_id: threadId, id: randomUUID(), message });
  else await rpc("threads.send", { thread_id: threadId, message });
  accepted?.();
  return (queued ? refresh(threadMachine(threadId)) : loadThread(threadId)).then(
    () => true,
    () => false,
  );
}
