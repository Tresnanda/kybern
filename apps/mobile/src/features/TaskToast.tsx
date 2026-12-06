import { dismissToast, restoreTask, useTasks } from "../state/tasks";
import { Toast } from "../ui/Toast";
import { attempt, openThread } from "./taskActions";

/**
 * "ADE-14 started · Open" or "ADE-14 deleted · Undo" on the kit's floating
 * glass toast, above the home indicator (and `bottom` more, over a bottom bar).
 */
export function TaskToast({ bottom = 0 }: { bottom?: number }) {
  const { toast } = useTasks();
  if (!toast) return null;
  const action = toast.action;
  return (
    <Toast
      key={toast.id}
      text={toast.text}
      bottom={bottom}
      action={
        action?.kind === "undo"
          ? {
              title: "Undo",
              label: "Undo delete",
              icon: "arrow.uturn.backward",
              onPress: () => attempt(() => restoreTask(action.taskId), dismissToast),
            }
          : action?.kind === "open"
            ? {
                title: "Open",
                label: "Open run",
                onPress: () => {
                  dismissToast();
                  openThread(action.threadId);
                },
              }
            : undefined
      }
    />
  );
}
