// A message the transcript sends on the reader's behalf (a sign-in chip, "Reply in chat",
// "Change answer"): queued behind a running turn, otherwise sent as the next turn.
import { randomUUID } from "expo-crypto";
import type { ContentPart } from "../../../../packages/kybern-client/src/types";
import { getState, loadThread, refresh, rpc } from "./runtime";

export async function sendFollowUp(threadId: string, text: string | ContentPart[]) {
  const thread = getState().threads.find((item) => item.id === threadId);
  const message = { parts: typeof text === "string" ? [{ type: "text" as const, text }] : text };
  if (thread?.status === "running" || thread?.status === "awaiting-approval") {
    await rpc("queue.add", { thread_id: threadId, id: randomUUID(), message });
    await refresh();
  } else {
    await rpc("threads.send", { thread_id: threadId, message });
    await loadThread(threadId);
  }
}
