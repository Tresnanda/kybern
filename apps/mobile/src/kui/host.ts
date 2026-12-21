// `UiHost` for a block in a thread's reply: what `kybern.reply`, `kybern.open` and `kybern.copy` do on the phone, through
// the paths the app already has (the transcript's follow-up send and queue, Expo Router screens, the clipboard).
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { Linking } from "react-native";
import type { UiHost, UiHostAction, UiOpenTarget } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { replyParts } from "../../../../packages/kybern-client/src/userInput";
import { sendFollowUp } from "../state/followUp";
import { getState } from "../state/runtime";
import { haptics } from "../ui/haptics";
import { failedToast } from "../ui/failedToast";
import { showToast } from "../ui/Toast";

/** A reply's message parts: the shared reply chip, which the reader sees as its label and the agent receives with the
 * text and the value as JSON (`replyParts`, as on the desktop). */
export const replyMessageParts = (action: Extract<UiHostAction, { kind: "reply" }>) => replyParts(action);

/** The project of the thread a block is in. */
const threadProject = (threadId: string | null) => (threadId ? getState().threads.find((t) => t.id === threadId)?.project_id ?? null : null);

/** Open what a block names with the app's own screens. */
export function openUiTarget(threadId: string | null, target: UiOpenTarget) {
  const projectId = threadProject(threadId);
  switch (target.kind) {
    case "file":
      if (!projectId) return;
      router.push({
        pathname: "/file",
        params: { projectId, path: target.path, ...(threadId ? { threadId, scope: "thread" } : {}), ...(target.line ? { line: String(target.line) } : {}) },
      });
      return;
    case "diff":
      if (threadId) router.push({ pathname: "/workspace", params: { threadId, tab: "Changes" } });
      return;
    case "task":
      router.push({ pathname: "/todo-item", params: { id: target.id } });
      return;
    case "note":
      router.push({ pathname: "/note", params: { id: target.id } });
      return;
    case "thread":
      router.push({ pathname: "/thread/[id]", params: { id: target.id } });
      return;
    case "pr":
      if (projectId) router.push({ pathname: "/pull", params: { projectId, number: String(target.number) } });
      return;
    case "commit":
      copyText(target.sha, "Commit id copied");
      return;
    case "url":
      if (/^https?:\/\//i.test(target.url)) void Linking.openURL(target.url).catch(() => {});
      return;
  }
}

function copyText(text: string, done = "Copied") {
  void Clipboard.setStringAsync(text).then(
    () => {
      haptics.select();
      showToast(done);
    },
    () => {},
  );
}

export function threadHost(threadId: string, environment: UiHost["environment"]): UiHost {
  return {
    environment,
    act(action) {
      if (action.kind === "reply") {
        haptics.success();
        sendFollowUp(threadId, replyMessageParts(action)).catch((e) => failedToast(e, "send your answer", { params: { thread_id: threadId } }));
      } else if (action.kind === "open") openUiTarget(threadId, action.target);
      else copyText(action.text);
    },
  };
}
