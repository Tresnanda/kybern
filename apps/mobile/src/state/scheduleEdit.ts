// The schedule being edited, shared by the editor page and the sheets it opens (the agent, the time), which are routes of their
// own and change the draft the page shows. One schedule is edited at a time; the page starts it when it opens and ends it when it
// closes.
import { useSyncExternalStore } from "react";
import type { Preset } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import type { MachineId, ScheduleDraft } from "../../../../packages/kybern-client/src/types";

export interface Editing {
  /** The list key of the schedule, or `new:<n>` for one not saved yet. */
  key: string;
  draft: ScheduleDraft;
  /**
   * "Certain days" and "Every weekday" are both weekly timings: the choice stays what was picked, even on Monday to Friday.
   */
  preset: Preset;
  /** The draft the page opened with, to tell an edit from nothing. */
  saved: ScheduleDraft | null;
  /** The machine that keeps the schedule; absent for a new one. */
  holder?: MachineId;
}

let current: Editing | null = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const publish = (next: Editing | null) => {
  current = next;
  listeners.forEach((fn) => fn());
};

export const editingNow = () => current;
export const useEditing = (): Editing | null => useSyncExternalStore(subscribe, () => current, () => current);

export const startEditing = (next: Editing) => publish(next);
export const stopEditing = (key: string) => {
  if (current?.key === key) publish(null);
};
export const patchDraft = (patch: Partial<ScheduleDraft>) => {
  if (current) publish({ ...current, draft: { ...current.draft, ...patch } });
};
export const setEditing = (patch: Partial<Pick<Editing, "preset" | "draft" | "saved">>) => {
  if (current) publish({ ...current, ...patch });
};
