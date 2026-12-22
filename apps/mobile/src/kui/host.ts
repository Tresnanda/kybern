// `UiHost` for a block in a thread's reply: what `kybern.reply`, `kybern.open` and `kybern.copy` do on the phone, through
// the paths the app already has (the transcript's follow-up send and queue, Expo Router screens, the clipboard).
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { Linking } from "react-native";
import type { UiHost, UiHostAction, UiOpenTarget } from "../../../../packages/kybern-client/src/ui/contract.ts";
import { safeUiTarget } from "../../../../packages/kybern-client/src/ui/open.ts";
import { fixReplyParts, replyParts, type ReplySource } from "../../../../packages/kybern-client/src/userInput.ts";
import type { ContentPart, Thread } from "../../../../packages/kybern-client/src/types.ts";
import { knownThread, threadFeatures } from "../state/runtime";
import { haptics } from "../ui/haptics";
import { failedToast } from "../ui/failedToast";
import { showToast } from "../ui/Toast";
import type { PhoneContext } from "../state/problems";
import { sendReply } from "./replies";

/** `node`: the control that replied by itself (a `Choice` without a handler), so its block shows the answer there. */
export type UiAction = UiHostAction & { node?: string };
/** `act` on a reply says whether the message got away. */
export type ThreadUiHost = Omit<UiHost, "act"> & { act(action: UiAction): Promise<boolean> | void };

const threadOf = (threadId: string | null) => (threadId ? knownThread(threadId) : undefined);
/** The project of the thread a block is in. */
export const threadProject = (threadId: string | null) => threadOf(threadId)?.project_id ?? null;
/** The threads whose page has a composer; in any other a block can't reply either. */
export const takesMessages = (thread: Pick<Thread, "status" | "subagent" | "inbound" | "moved"> | null | undefined): boolean => !!thread && thread.status !== "archived" && !thread.subagent && !thread.inbound && !thread.moved;

/** An answer that did not get away: the control is open again, and nothing sends it later. */
export const ANSWER_CONTEXT: PhoneContext = { action: "send your answer", unsent: { title: "Your answer wasn't sent", again: "Choose again" } };

/** The success tap waits for the computer to take the message: until then nothing is certain. */
function send(threadId: string, parts: ContentPart[], context: PhoneContext): Promise<boolean> {
  return sendReply(threadId, parts, haptics.success).then(
    () => true,
    (e) => {
      failedToast(e, context, { params: { thread_id: threadId } });
      return false;
    },
  );
}

/** "Ask to fix" on a block that cannot run. */
export function askToFix(threadId: string, block: Parameters<typeof fixReplyParts>[0]) {
  void send(threadId, fixReplyParts(block, { features: threadFeatures(threadId) }), { action: "ask for a fix" });
}

/** Opens in quick succession from one gesture count as one. */
const OPEN_GAP_MS = 250;
let openedAt = 0;

/** Open what a block names with the app's own screens. `quiet`: the caller shows that an ID was copied itself. */
export function openUiTarget(threadId: string | null, requested: UiOpenTarget, quiet = false) {
  const target = safeUiTarget(requested);
  if (!target || Date.now() - openedAt < OPEN_GAP_MS) return;
  openedAt = Date.now();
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
      copyText(target.sha, quiet ? undefined : "Commit ID copied");
      return;
    case "url":
      void Linking.openURL(target.url).catch((e) => failedToast(e, "open the link"));
      return;
  }
}

/** `done`: words for a copy whose control has no check of its own to show. */
function copyText(text: string, done?: string) {
  void Clipboard.setStringAsync(text).then(
    () => done && showToast(done),
    () => {},
  );
}

export function threadHost(threadId: string, source: ReplySource, environment: UiHost["environment"]): ThreadUiHost {
  return {
    environment,
    act(action) {
      if (action.kind === "reply") {
        if (!takesMessages(threadOf(threadId))) return Promise.resolve(false);
        return send(threadId, replyParts(action, { source: { ...source, ...(action.node ? { node: action.node } : {}) }, features: threadFeatures(threadId) }), ANSWER_CONTEXT);
      }
      if (action.kind === "open") openUiTarget(threadId, action.target);
      else copyText(action.text);
    },
  };
}
