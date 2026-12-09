// What can be done with a schedule from its row or its page: edit it, open its thread, pause or resume it, run it now, delete it.
// One place for the row's long-press and the editor's "…" menu, so they never drift apart.
import { router } from "expo-router";
import { listKey } from "../../../../packages/kybern-client/src/scheduleHomes.ts";
import { scheduleTitle } from "../../../../packages/kybern-client/src/scheduleDraft.ts";
import { deleteSchedule, openScheduleThread, runScheduleNow, setScheduleEnabled, type ListedSchedule } from "../state/schedules";
import { openableThread } from "../state/schedulesModel";
import { confirm } from "../ui/Alert";
import type { MenuItem } from "../ui/menuModel";

/** Delete after asking: it removes the schedule and its history, though not the threads it started. */
export function confirmDelete(schedule: ListedSchedule, after?: () => void) {
  const name = scheduleTitle(schedule);
  confirm({
    title: `Delete “${name}”?`,
    message: "It stops running and its run history is removed. The threads it started stay.",
    confirm: "Delete schedule",
    onConfirm: () => {
      void deleteSchedule(schedule, name);
      after?.();
    },
  });
}

/**
 * The actions of a schedule. The row's long-press (`edit`): Edit, Open thread, Run now, Delete; its Toggle pauses and resumes.
 * The editor's "…" (`edit: false`): Run now, Open thread, Pause or Resume, Move to the machine offered, Discard changes while
 * there are some, Delete. A schedule on a machine that is away has none.
 */
export function scheduleMenuItems(
  schedule: ListedSchedule,
  options: { edit?: boolean; afterDelete?: () => void; move?: { name: string; onPress: () => void } | null; discard?: (() => void) | null } = {},
): MenuItem[] {
  if (schedule.unavailable) return [];
  const thread = openableThread(schedule);
  const name = scheduleTitle(schedule);
  const editor = options.edit === false;
  const open = thread ? [{ title: "Open thread", icon: "arrow.up.right" as const, onPress: () => openScheduleThread(thread.threadId, thread.machineId) }] : [];
  const run = { title: "Run now", icon: "bolt" as const, onPress: () => void runScheduleNow(schedule, name) };
  const remove = { title: "Delete", icon: "trash" as const, destructive: true, onPress: () => confirmDelete(schedule, options.afterDelete) };
  if (!editor)
    return [
      { title: "Edit", icon: "pencil" as const, onPress: () => router.push({ pathname: "/schedule", params: { key: listKey(schedule.holder, schedule.id) } }) },
      ...open,
      run,
      remove,
    ];
  return [
    run,
    ...open,
    schedule.enabled
      ? { title: "Pause", icon: "pause.circle" as const, onPress: () => void setScheduleEnabled(schedule, false) }
      : { title: "Resume", icon: "play.circle" as const, onPress: () => void setScheduleEnabled(schedule, true) },
    ...(options.move ? [{ title: `Move to ${options.move.name}`, icon: "laptopcomputer" as const, onPress: options.move.onPress }] : []),
    ...(options.discard ? [{ title: "Discard changes", icon: "arrow.uturn.backward" as const, onPress: options.discard }] : []),
    remove,
  ];
}
