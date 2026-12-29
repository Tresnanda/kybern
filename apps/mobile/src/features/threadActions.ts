import { router } from "expo-router";
import { useMemo } from "react";
import { moveBanner } from "../../../../packages/kybern-client/src/continueOn";
import { isSubagentThread } from "../../../../packages/kybern-client/src/subagents";
import { machineParity } from "../state/machineActions";
import { machineHub, useMachineView } from "../state/runtime";
import { offersMachineMoves, threadMachineModel } from "../state/threadMachineModel";
import type { Thread } from "../state/protocol";
import { errorText, mutateThread } from "../state/runtime";
import { failedToast } from "../ui/failedToast";
import type { MenuItem } from "../ui/menuModel";
import { showToast } from "../ui/Toast";
import { places, type Place } from "./restoredPlaces";

/**
 * Archive a thread, then "Thread archived · Undo" for five seconds. Rejects when
 * the archive failed. `updatedAt` (the thread's before archiving) lets Undo put
 * it back in its place.
 */
export async function archiveThread(threadId: string, updatedAt?: string) {
  await mutateThread("threads.archive", { thread_id: threadId }, { status: "archived" });
  showArchivedToast(threadId, updatedAt);
}

const ARCHIVE_UNDO_MS = 5000;

/** "Thread archived · Undo": Undo brings the thread back where it was in the lists. */
export function showArchivedToast(threadId: string, updatedAt?: string) {
  const place: Place | undefined = updatedAt ? { before: updatedAt } : undefined;
  if (place) {
    places.set(threadId, place);
    // Not undone: a later unarchive is a fresh return and goes to the top.
    setTimeout(() => {
      if (!place.undone && places.get(threadId) === place) places.delete(threadId);
    }, ARCHIVE_UNDO_MS + 1000);
  }
  showToast(
    "Thread archived",
    {
      title: "Undo",
      label: "Undo archive",
      icon: "arrow.uturn.backward",
      onPress: () => {
        if (place) place.undone = true;
        void unarchiveThread(threadId).then((ok) => {
          if (!ok && places.get(threadId) === place) places.delete(threadId);
        });
      },
    },
    ARCHIVE_UNDO_MS,
  );
}


/** Bring an archived thread back as idle. A failure is a toast with Try again; resolves false then. */
export async function unarchiveThread(threadId: string, { announce = false }: { announce?: boolean } = {}): Promise<boolean> {
  try {
    await mutateThread("threads.unarchive", { thread_id: threadId }, { status: "idle" });
    if (announce) showToast("Thread unarchived");
    return true;
  } catch (e) {
    failedToast(e, "unarchive the thread", { params: { thread_id: threadId }, retry: () => void unarchiveThread(threadId) });
    return false;
  }
}

/** The actions behind a thread row's long-press (Threads list, iPad sidebar). */
export function threadMenuItems(
  thread: Thread,
  options: {
    refresh: () => unknown;
    onError?: (message: string) => void;
    /** The computer groups inactive threads in Older (a 0.25 daemon), so "Never move to Older" means something. */
    older?: boolean;
  },
): MenuItem[] {
  const fail = (e: unknown) => options.onError?.(errorText(e, "change the thread"));
  const update = (patch: { pinned?: boolean; keep_out_of_older?: boolean; move_out_of_older?: boolean }) => {
    // Pinning shows at once; the machine's answer reconciles the row.
    const shown = patch.pinned !== undefined ? { pinned: patch.pinned } : {};
    void mutateThread("threads.update", { thread_id: thread.id, ...patch }, shown)
      .then(options.refresh)
      .catch(fail);
  };
  const archived = thread.status === "archived";
  const items: MenuItem[] = [
    {
      title: thread.pinned ? "Unpin thread" : "Pin thread",
      icon: thread.pinned ? "pin.fill" : "pin",
      onPress: () => update({ pinned: !thread.pinned }),
    },
  ];
  if (!archived && thread.older_at)
    items.push({ title: "Move out of Older", icon: "arrow.up", onPress: () => update({ move_out_of_older: true }) });
  if (!archived && thread.keep_out_of_older)
    items.push({ title: "Allow moving to Older", icon: "clock", onPress: () => update({ keep_out_of_older: false }) });
  else if (!archived && options.older && !thread.pinned)
    items.push({ title: "Never move to Older", icon: "clock.badge.xmark", onPress: () => update({ keep_out_of_older: true }) });
  items.push(
    archived
      ? { title: "Unarchive thread", icon: "tray.and.arrow.up", onPress: () => void unarchiveThread(thread.id, { announce: true }) }
      : { title: "Archive thread", icon: "archivebox", onPress: () => void archiveThread(thread.id, thread.updated_at).catch(fail) },
  );
  return items;
}

// ---- ADE-99: moving a thread to another machine ----
/**
 * "Fork to another machine…" and "Continue on another machine…" for the thread menu. Empty with one machine, for a free chat or a
 * subagent, a thread in a sandbox, while the thread is moving, and when the thread's machine runs a version older than the gate (hidden, not disabled).
 */
export function useThreadMachineItems(thread: Thread | null | undefined): MenuItem[] {
  const view = useMachineView();
  return useMemo(() => {
    if (!thread || thread.sandbox || isSubagentThread(thread) || moveBanner(thread)) return [];
    const machine = machineHub().machineOfThread(thread.id);
    if (!machine || !machineParity(machine)) return [];
    const model = threadMachineModel({ machines: view.machines, projects: view.projects, threadMachine: machine, projectId: thread.project_id, gate: machineParity });
    if (!offersMachineMoves(model, view.machines.length)) return [];
    const open = (mode: "fork" | "move") => router.push({ pathname: "/fork-machine", params: { threadId: thread.id, mode } });
    return [
      { title: "Fork to another machine…", icon: "arrow.triangle.branch" as const, onPress: () => open("fork") },
      { title: "Continue on another machine…", icon: "arrow.triangle.swap" as const, onPress: () => open("move") },
    ];
  }, [thread, view]);
}

/**
 * The app's other places for a threads header's "…", after Start a thread. The phone's Home capsule already has
 * Tasks, Notes and Settings, so the Threads screen lists the rest; the iPad sidebar (`everything`) is the one way
 * there on a wide layout and lists them all.
 */
export function destinationItems({ approvals, everything = false }: { approvals: number; everything?: boolean }): MenuItem[] {
  const go = (path: "/todo" | "/notes" | "/projects" | "/pulls" | "/activity" | "/sessions" | "/settings") => () =>
    everything ? router.navigate(path) : router.push(path);
  return [
    ...(everything
      ? [
          { title: "Tasks", icon: "checklist" as const, onPress: go("/todo") },
          { title: "Notes", icon: "doc.text" as const, onPress: go("/notes") },
        ]
      : []),
    { title: "Projects", icon: "folder", onPress: go("/projects") },
    { title: "Pull requests", icon: "arrow.triangle.pull", onPress: go("/pulls") },
    {
      title: "Activity",
      icon: "waveform.path",
      subtitle: approvals ? `${approvals} waiting for you` : undefined,
      onPress: go("/activity"),
    },
    { title: "Resume a session", icon: "clock.arrow.circlepath", onPress: go("/sessions") },
    ...(everything ? [{ title: "Settings", icon: "gearshape" as const, onPress: go("/settings") }] : []),
  ];
}
