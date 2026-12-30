// What the phone does with a thread that runs in a sandbox: the messages that wait for it, why one failed or vanished, and "Sleep now"
// and "Delete sandbox" in the thread menus. The words and rules are in `state/sandbox.ts`; every call goes to the computer the
// thread belongs to. Nothing moves a thread out of its sandbox by itself: "Run on …" is only ever a tap.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import type { PendingSend } from "../../../../packages/kybern-client/src/pendingSends";
import { deleteSandboxAsk, deleteSandboxAskAgain, leaveUnsavedAsk, onSandboxComputer, sandboxCardSays } from "../../../../packages/kybern-client/src/sandboxRecovery";
import { problemOf } from "../../../../packages/kybern-client/src/problem";
import { SANDBOX_DELETE_ACTION } from "../../../../packages/kybern-client/src/problems";
import { deleteSandboxLabel } from "../../../../packages/kybern-client/src/sandboxes";
import { SANDBOXES_FEATURE, type QueuedMessage, type SandboxDeleteParams, type SandboxGetResult, type Thread } from "../state/protocol";
import { knownThread, machineNameFor, rpc, threadSupports, useThreadConnection, useThreadValue } from "../state/runtime";
import { computerName, createWaitingSends, failedSandbox, lostSandbox, offersDelete, offersSleep, sandboxClosed, sandboxWaitLine, waitsForSandbox } from "../state/sandbox";
import type { Block } from "../state/transcript";
import { confirm } from "../ui/Alert";
import { failedToast } from "../ui/failedToast";
import type { MenuItem } from "../ui/menuModel";
import { Empty, T } from "../ui/primitives";
import { showToast } from "../ui/Toast";

const computerOf = (threadId: string) => machineNameFor({ thread_id: threadId });

// ---- what the daemon says in the thread ----

/** Work that couldn't be saved, a sandbox that vanished or was found again. While the card at the end of the thread says the same, only the card shows. */
export function SandboxNoticeRow({ threadId, block }: { threadId: string; block: Extract<Block, { kind: "notice" }> }) {
  const sandbox = useThreadValue(threadId, (snapshot) => snapshot.thread?.sandbox);
  if (sandboxCardSays(block, sandbox)) return null;
  return (
    <View style={{ paddingVertical: 12 }}>
      <T variant="caption" tone="secondary">
        {onSandboxComputer(block.text, computerName(computerOf(threadId)))}
      </T>
    </View>
  );
}

// ---- waiting messages ----

const NO_QUEUE: QueuedMessage[] = [];

/** The first message that waits for the thread's sandbox stands in the conversation; the rest stay in the queue's tray. */
export function useSandboxWaiting(thread: Thread | null | undefined, queued: readonly QueuedMessage[], pending: readonly PendingSend[]) {
  const id = thread?.id;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const project = useMemo(() => createWaitingSends(), [id]);
  const waits = waitsForSandbox(thread);
  const waiting = waits ? queued : NO_QUEUE;
  const after = useMemo(() => (waits ? queued.slice(1) : queued), [waits, queued]);
  return {
    pending: project(waiting, pending, thread?.sandbox?.since ?? ""),
    queued: after,
    line: sandboxWaitLine(thread, waiting.length > 0),
    hasWaiting: waiting.length > 0,
    /** The one that stands in the conversation. */
    first: waiting[0]?.id ?? null,
  };
}

// ---- a sandbox that failed or vanished ----

/** An answer on the panel. */
export interface Fix {
  label: string;
  onPress: () => void;
  /** Under way: saving the work into a worktree takes a moment. */
  busy?: boolean;
  disabled?: boolean;
}

/** A sandbox that couldn't start, or that vanished with work in it: why, and the two ways on. */
export interface SandboxEnd {
  service: string;
  title: string;
  body: string;
  details: string;
  no: Fix;
  yes: Fix;
}

/** The thread goes on on its own computer. Work that is only in the sandbox stops it first, and the person decides about that. */
async function runThere(thread: Thread, leaveUnsaved = false) {
  const computer = computerName(computerOf(thread.id));
  try {
    await rpc("sandbox.run_here", { thread_id: thread.id, ...(leaveUnsaved ? { leave_unsaved: true } : {}) });
  } catch (e) {
    const ask = leaveUnsaved ? null : leaveUnsavedAsk(e);
    if (ask) return confirm({ title: ask.title, message: ask.body, confirm: ask.confirm, onConfirm: () => void runThere(thread, true) });
    failedToast(e, `run it on ${computer}`, { params: { thread_id: thread.id } });
  }
}

/** Why the thread's sandbox isn't there, or what went with it; null while neither is so. `onReply`: the person goes on by writing. */
export function useSandboxEnd(thread: Thread | null | undefined, waiting: boolean, onReply: () => void): SandboxEnd | null {
  const id = thread?.id ?? "";
  const reachable = useThreadConnection(id).open;
  const [busy, setBusy] = useState<"again" | "there" | null>(null);
  const sandbox = thread?.status === "archived" ? undefined : thread?.sandbox;
  // A message that waits says it itself: a new sandbox starts for it.
  const gone = sandbox?.stage === "deleted" && !waiting && threadSupports(id, SANDBOXES_FEATURE) ? sandbox : undefined;
  const lost = useLost(id, gone?.since);
  const reply = useRef(onReply);
  reply.current = onReply;
  return useMemo(() => {
    if (!thread || !sandbox) return null;
    const computer = computerOf(thread.id);
    // One at a time; the pressed one says that it is under way.
    const way = (which: "again" | "there", label: string, work: () => Promise<void>): Fix => ({
      label,
      busy: busy === which,
      disabled: busy !== null || !reachable,
      onPress: () => {
        setBusy(which);
        void work().finally(() => setBusy(null));
      },
    });
    const there = (label: string) => way("there", label, () => runThere(thread));
    if (sandbox.stage === "failed") {
      const { again, runThere: label, ...words } = failedSandbox(thread, { waiting, computer });
      // The same sandbox again, or a new one with the saved work; the messages that wait go to it.
      const retry = async () => {
        await rpc("sandbox.retry", { thread_id: thread.id }).catch((e) => failedToast(e, "start the sandbox", { params: { thread_id: thread.id } }));
      };
      return { service: sandbox.service, ...words, no: there(label), yes: way("again", again, retry) };
    }
    const found = gone && lostSandbox(gone, lost, computer);
    if (!found) return null;
    const { runThere: label, ...words } = found;
    // A reply goes on in a new sandbox, as the composer says.
    return { service: sandbox.service, ...words, no: there(label), yes: { label: "Reply", onPress: () => reply.current() } };
  }, [thread, sandbox, waiting, gone, lost, busy, reachable]);
}

/** What went with a sandbox that is gone since `since`. */
function useLost(threadId: string, since: string | undefined): SandboxGetResult["lost"] {
  const [found, setFound] = useState<{ since: string; lost: SandboxGetResult["lost"] }>();
  useEffect(() => {
    if (!since) return;
    let current = true;
    // Without an answer the thread still says that its sandbox is deleted.
    rpc("sandbox.get", { thread_id: threadId }).then(({ lost }) => current && setFound({ since, lost }), () => {});
    return () => {
      current = false;
    };
  }, [threadId, since]);
  return found && found.since === since ? found.lost : undefined;
}

// ---- the menus ----

async function sleep(thread: Thread) {
  try {
    await rpc("sandbox.sleep", { thread_id: thread.id });
  } catch (e) {
    failedToast(e, "put the sandbox to sleep", { params: { thread_id: thread.id } });
  }
}

const titleOf = (id: string) => knownThread(id)?.title;

async function askDelete(thread: Thread) {
  try {
    ask(thread, await rpc("sandbox.get", { thread_id: thread.id }));
  } catch (e) {
    failedToast(e, "read the sandbox", { params: { thread_id: thread.id } });
  }
}

function ask(thread: Thread, found: SandboxGetResult) {
  const question = deleteSandboxAsk(thread, found, titleOf);
  confirm({ title: question.title, message: question.body, confirm: question.confirm, onConfirm: () => void remove(thread, question.params) });
}

async function remove(thread: Thread, params: SandboxDeleteParams) {
  try {
    await rpc("sandbox.delete", params);
  } catch (e) {
    // Another thread joined, or more work would be lost, since the question was asked: ask again with what is there now.
    const now = await rpc("sandbox.get", { thread_id: thread.id }).catch(() => null);
    if (now && deleteSandboxAskAgain(params, now)) return ask(thread, now);
    failedToast(e, "delete the sandbox", { params: { thread_id: thread.id } });
  }
}

/** A project that can't be removed yet: the question for the first sandbox that stands in the way. `null` when nothing does. */
export function sandboxInTheWay(error: unknown): { title: string; icon: "trash"; onPress: () => void } | null {
  const action = problemOf(error)?.action;
  const ids = action?.id === SANDBOX_DELETE_ACTION ? (action.params as { threads?: string[] } | undefined)?.threads : undefined;
  const thread = (ids ?? []).map((id) => knownThread(id)).find((known) => known && offersDelete(known));
  return thread ? { title: "Delete sandbox…", icon: "trash", onPress: () => void askDelete(thread) } : null;
}

/** "Sleep now" and "Delete acme-web-2…"; empty for a thread on a computer, or on a daemon without them. */
export function sandboxMenuItems(thread: Thread | null | undefined): MenuItem[] {
  if (!thread?.sandbox || !threadSupports(thread.id, SANDBOXES_FEATURE)) return [];
  return [
    ...(offersSleep(thread) ? [{ title: "Sleep now", icon: "moon" as const, onPress: () => void sleep(thread) }] : []),
    ...(offersDelete(thread) ? [{ title: deleteSandboxLabel(thread.sandbox), icon: "trash" as const, destructive: true, onPress: () => void askDelete(thread) }] : []),
  ];
}

// ---- its files, changes and terminals ----

/** What is only in the sandbox shows once it runs; asleep is a calm sentence, never an error. */
export function InSandbox({ thread, children }: { thread: Thread | null | undefined; children: ReactNode }) {
  const closed = sandboxClosed(thread?.sandbox);
  if (!closed) return <>{children}</>;
  return (
    <View style={{ paddingHorizontal: 24 }}>
      <Empty icon={thread?.sandbox?.stage === "asleep" ? "moon" : "server.rack"} title={closed.title} detail={closed.detail} />
    </View>
  );
}
