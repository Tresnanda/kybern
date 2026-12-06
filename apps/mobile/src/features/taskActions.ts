import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Alert } from "../ui/Alert";
import type { MenuItem } from "../ui/menuModel";
import {
  deleteTask,
  setTaskPriority,
  setTaskStatus,
} from "../state/tasks";
import {
  PRIORITY_LABEL,
  PRIORITY_MENU_ORDER,
  STATUS_LABEL,
  USER_STATUSES,
  latestRun,
  taskTitle,
} from "../state/tasksModel";
import type { TaskItem, TaskPriority, TaskStatus } from "../state/protocol";
import { problemFor } from "../state/runtime";

function fail(e: unknown) {
  const problem = problemFor(e, "update the task");
  Alert.alert(problem.title, problem.body, [{ text: "OK" }]);
}
/** Run an action and tell the reader what to do if it fails. */
export function attempt(work: () => Promise<unknown>, after?: () => void) {
  void work().then(() => after?.(), fail);
}

export function openTask(id: string) {
  router.push({ pathname: "/todo-item", params: { id } });
}
export function openSend(id: string) {
  router.push({ pathname: "/todo-send", params: { id } });
}
export function openThread(id: string) {
  router.push({ pathname: "/thread/[id]", params: { id } });
}

export function changeStatus(task: Pick<TaskItem, "id">, status: TaskStatus) {
  void Haptics.selectionAsync();
  attempt(() => setTaskStatus(task.id, status));
}
export function changePriority(
  task: Pick<TaskItem, "id">,
  priority: TaskPriority,
) {
  void Haptics.selectionAsync();
  attempt(() => setTaskPriority(task.id, priority));
}

/** Status as a submenu: every status a person can set, the current one checked. */
export function statusMenuItems(task: TaskItem): MenuItem[] {
  return USER_STATUSES.map((status) => ({
    title: STATUS_LABEL[status],
    checked: status === task.status,
    onPress: status === task.status ? undefined : () => changeStatus(task, status),
  }));
}

/** Priority as a submenu, the current one checked. */
export function priorityMenuItems(task: TaskItem): MenuItem[] {
  return PRIORITY_MENU_ORDER.map((priority) => ({
    title: PRIORITY_LABEL[priority],
    checked: priority === task.priority,
    onPress: priority === task.priority ? undefined : () => changePriority(task, priority),
  }));
}

/**
 * The themed menu behind a task's long-press and its "…" button (pass to
 * `ContextMenu`, `MenuButton` or a PageChrome menu action).
 */
export function taskMenuItems(task: TaskItem, options: { afterDelete?: () => void } = {}): MenuItem[] {
  const run = latestRun(task);
  return [
    task.status !== "done"
      ? { title: "Mark done", icon: "checkmark.circle", onPress: () => changeStatus(task, "done") }
      : { title: "Move to To do", icon: "arrow.uturn.backward", onPress: () => changeStatus(task, "todo") },
    { title: "Status", subtitle: STATUS_LABEL[task.status], icon: "circle.dotted", children: statusMenuItems(task) },
    { title: "Priority", subtitle: PRIORITY_LABEL[task.priority], icon: "chart.bar", children: priorityMenuItems(task) },
    run
      ? { title: `Open run ${run.number}`, icon: "arrow.up.right", onPress: () => openThread(run.thread_id) }
      : { title: "Send to agent…", icon: "paperplane", onPress: () => openSend(task.id) },
    {
      title: "Delete task",
      icon: "trash",
      destructive: true,
      onPress: () => attempt(() => deleteTask(task.id), options.afterDelete),
    },
  ];
}
