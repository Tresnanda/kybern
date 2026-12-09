// Schedules on the phone (#297; the desktop's `apps/gpuix/src/schedules/store.ts`). A schedule lives on the daemon of the machine
// that keeps it, so the list is every reachable machine's schedules together, each machine's last list kept for when it is away
// ("Offline", read-only). Reads and every change go to the machine that keeps the schedule; `schedules.changed` keeps the list
// fresh. The rules (where a schedule is made or moved, what a row says) are in `schedulesModel.ts`.
import { router } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import type { KybernClient } from "../../../../packages/kybern-client/src/client";
import { OfflineError } from "../../../../packages/kybern-client/src/machineClient";
import { listKey, mergeLists, type Holder, type ListedSchedule, type MachineList } from "../../../../packages/kybern-client/src/scheduleHomes.ts";
import { staysOn } from "../../../../packages/kybern-client/src/scheduleDraft.ts";
import {
  NETWORK_FEATURES,
  type MachineId,
  type Schedule,
  type ScheduleDraft,
  type ScheduleRun,
  type SchedulesChangedNotification,
  type SchedulesPreviewResult,
} from "../../../../packages/kybern-client/src/types";
import { showToast } from "../ui/Toast";
import { failedToast } from "../ui/failedToast";
import { listCache } from "./listCache";
import { phoneMachines, planCreate, planSave, projectCopiesOf, type MachineFacts } from "./schedulesModel";
import { machineHub, useMachineView } from "./runtime";

export type { ListedSchedule };
export { listKey };

interface State {
  /** Every machine's schedules, keyed by `listKey`. */
  schedules: Record<string, ListedSchedule>;
  /** The first read of the machines finished. */
  loaded: boolean;
  /** Nothing could be read: no machine answered and nothing was kept from before. */
  failed: boolean;
}

let state: State = { schedules: {}, loaded: false, failed: false };
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const publish = (patch: Partial<State> = {}) => {
  state = { ...state, schedules: mergeLists(lists), ...patch };
  listeners.forEach((fn) => fn());
};
export const schedulesNow = () => state;
export function useSchedulesState<T>(select: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => select(state), () => select(state));
}

/** Each machine's last list, by machine id. */
const lists: Record<Holder, MachineList> = {};
let cacheRead = false;
/** A machine that is away when the app starts still shows the rows it had, marked unavailable. */
function readCache() {
  if (cacheRead) return;
  cacheRead = true;
  for (const c of machineHub().set.connections()) {
    const kept = listCache().get<Schedule>(c.record.machineId, "schedules");
    if (kept?.length && !lists[c.record.machineId]) lists[c.record.machineId] = { schedules: kept, offline: true };
  }
}

const LIVE = new Set(["online", "relaying", "needs-update"]);
/** The machines the phone reads schedules from: every one it is connected to. */
const liveIds = (): MachineId[] =>
  machineHub()
    .set.connections()
    .filter((c) => LIVE.has(c.status))
    .map((c) => c.record.machineId);

/** The machines in the order the phone lists them: the computer it is at first. */
export function machineFacts(): MachineFacts[] {
  const hub = machineHub();
  return hub.view().machines.map((m) => ({ machineId: m.machineId, name: m.name, live: LIVE.has(m.status) }));
}

export const keepsSchedules = (machineId: MachineId) => !!machineHub().set.connection(machineId)?.features.has(NETWORK_FEATURES.schedulesHome);
export const machinesNow = () => phoneMachines(keepsSchedules);
const nameOf = (machineId: MachineId) => machineHub().set.displayName(machineId);

/** The client of the machine that keeps a schedule, or a sentence saying it is away. */
function clientOf(machineId: MachineId): KybernClient {
  const live = machineHub().liveClientFor(machineId);
  if (!live) throw new OfflineError(machineId, true, `${nameOf(machineId)} is offline. Try again when it’s back.`);
  return live;
}

let generation = 0;
async function readList(machineId: MachineId, token: number): Promise<void> {
  try {
    const result = await clientOf(machineId).call("schedules.list", {});
    if (token !== generation) return;
    lists[machineId] = { schedules: result.schedules, offline: false };
    listCache().put(machineId, "schedules", result.schedules);
    publish();
  } catch {
    if (token !== generation) return;
    // Away, or a Kybern without schedules: its last list stays, marked unavailable.
    if (lists[machineId]) lists[machineId] = { ...lists[machineId]!, offline: true };
    publish();
  }
}

export async function refreshSchedules() {
  readCache();
  const token = ++generation;
  const ids = liveIds();
  await Promise.all(ids.map((id) => readList(id, token)));
  if (token !== generation) return;
  // A machine that is not reachable keeps its list, marked away.
  for (const [id, list] of Object.entries(lists)) if (!ids.includes(id) && !list.offline) lists[id] = { ...list, offline: true };
  publish({ loaded: true, failed: !Object.keys(lists).length && !ids.length });
}

function putIn(holder: Holder, schedule: Schedule) {
  const list = lists[holder] ?? { schedules: [], offline: false };
  lists[holder] = { ...list, schedules: [...list.schedules.filter((s) => s.id !== schedule.id), schedule] };
  listCache().put(holder, "schedules", lists[holder]!.schedules);
}
function dropFrom(holder: Holder, id: string) {
  const list = lists[holder];
  if (!list) return;
  lists[holder] = { ...list, schedules: list.schedules.filter((s) => s.id !== id) };
  listCache().put(holder, "schedules", lists[holder]!.schedules);
}

/** Mounted with the Schedules screens: every machine's list and every change to it, until they unmount. */
export function useSchedulesFeed() {
  const view = useMachineView();
  const reachable = view.machines
    .filter((m) => LIVE.has(m.status))
    .map((m) => m.machineId)
    .sort()
    .join();
  useEffect(() => {
    readCache();
    const hub = machineHub();
    const offs = reachable
      .split(",")
      .filter(Boolean)
      .flatMap((holder) => {
        try {
          return [
            hub.set.handleFor(holder).onNotification("schedules.changed", (value) => {
              const event = value as SchedulesChangedNotification | null;
              if (event?.deleted_id) dropFrom(holder, event.deleted_id);
              if (event?.schedule) putIn(holder, event.schedule);
              publish();
            }),
          ];
        } catch {
          return [];
        }
      });
    void refreshSchedules();
    return () => {
      offs.forEach((off) => off());
      generation++;
    };
  }, [reachable]);
}

// ---- changes, each sent to the machine that keeps the schedule ----

/** Where a schedule the daemon handed over lives now: the machine that kept it, else the one the call went to. */
const holderOf = (schedule: Schedule, fallback: MachineId): MachineId => schedule.home_machine_id || fallback;

function settle(schedule: Schedule, from: MachineId, previous?: ListedSchedule): ListedSchedule {
  const holder = holderOf(schedule, from);
  if (previous && previous.holder !== holder) dropFrom(previous.holder, previous.id);
  putIn(holder, schedule);
  publish();
  return { ...schedule, holder };
}

/** A change that was made, or the sentence saying why it wasn't (no machine can take it). Failures of a call are thrown. */
export type Saved = { ok: true; schedule: ListedSchedule } | { ok: false; reason: string };

/** Make a schedule where the rules say (`planCreate`). */
export async function createSchedule(draft: ScheduleDraft): Promise<Saved> {
  const hub = machineHub();
  const view = hub.view();
  const plan = planCreate({
    draft,
    projects: projectCopiesOf(view.projects),
    machines: machineFacts(),
    order: [hub.homeMachineId, ...liveIds()].filter((id, i, all): id is string => !!id && all.indexOf(id) === i),
    m: machinesNow(),
  });
  if (!plan.ok) return plan;
  const schedule = await clientOf(plan.machineId).call("schedules.create", plan.draft);
  return { ok: true, schedule: settle(schedule, plan.machineId) };
}

/** Save changes where the schedule lives, or move it to the machine that should keep it now. */
export async function saveSchedule(listed: ListedSchedule, draft: ScheduleDraft): Promise<Saved> {
  const hub = machineHub();
  const result = planSave({ schedule: listed, draft, projects: projectCopiesOf(hub.view().projects), machines: machineFacts(), m: machinesNow() });
  if (!result.ok) return result;
  const plan = result.plan;
  const client = clientOf(plan.machineId);
  const schedule =
    plan.kind === "update"
      ? await client.call("schedules.update", { id: listed.id, draft: plan.draft })
      : await client.call("schedules.move", { id: listed.id, machine_id: plan.to, draft: plan.draft });
  return { ok: true, schedule: settle(schedule, plan.machineId, listed) };
}

/** Move to `machineId`, which keeps the timer from then on. */
export async function moveSchedule(listed: ListedSchedule, machineId: MachineId): Promise<ListedSchedule> {
  const schedule = await clientOf(listed.holder).call("schedules.move", { id: listed.id, machine_id: machineId });
  return settle(schedule, listed.holder, listed);
}

export async function setScheduleEnabled(schedule: ListedSchedule, enabled: boolean) {
  try {
    putIn(schedule.holder, await clientOf(schedule.holder).call("schedules.set_enabled", { id: schedule.id, enabled }));
    publish();
  } catch (error) {
    failedToast(error, enabled ? "resume the schedule" : "pause the schedule", { machineId: schedule.holder });
  }
}

/** Open a thread on the machine it lives on. */
export function openScheduleThread(threadId: string, machineId: MachineId) {
  machineHub().rememberThreadOwner(threadId, machineId);
  router.push({ pathname: "/thread/[id]", params: { id: threadId } });
}

export async function runScheduleNow(schedule: ListedSchedule, name: string): Promise<ScheduleRun | null> {
  try {
    const run = await clientOf(schedule.holder).call("schedules.run", { id: schedule.id });
    if (run.outcome === "started" && run.thread_id) {
      const threadId = run.thread_id;
      // A run's machine is named from the keeping machine's side: empty is that machine.
      const machineId = run.machine_id || schedule.holder;
      showToast(`${name} started`, { title: "Open", label: "Open run", onPress: () => openScheduleThread(threadId, machineId) });
    } else {
      showToast(run.reason ?? "The run didn’t start");
    }
    return run;
  } catch (error) {
    failedToast(error, "run the schedule", { machineId: schedule.holder });
    return null;
  }
}

export async function deleteSchedule(schedule: ListedSchedule, name: string) {
  try {
    await clientOf(schedule.holder).call("schedules.delete", { id: schedule.id });
    dropFrom(schedule.holder, schedule.id);
    publish();
    showToast(`${name} deleted`);
  } catch (error) {
    failedToast(error, "delete the schedule", { machineId: schedule.holder });
  }
}

/** The schedule's past runs, newest first; also refreshes the schedule itself. */
export async function loadRuns(schedule: ListedSchedule): Promise<ScheduleRun[]> {
  const result = await clientOf(schedule.holder).call("schedules.get", { id: schedule.id, run_limit: 50 });
  putIn(schedule.holder, result.schedule);
  publish();
  return result.runs;
}

/** The next run times of a timing, read from a machine that can say (any reachable one). */
export async function previewTiming(timing: ScheduleDraft["timing"], timeZone: string, prefer?: MachineId): Promise<SchedulesPreviewResult> {
  const ids = [prefer, machineHub().homeMachineId, ...liveIds()].filter((id): id is string => !!id);
  for (const id of ids) {
    const client = machineHub().liveClientFor(id);
    if (client) return client.call("schedules.preview", { timing, time_zone: timeZone, count: 5 });
  }
  throw new OfflineError("", false, "Connect to a computer to see the next runs.");
}

/** Whether an error means the keeping machine is away. */
export const isAway = (error: unknown) => error instanceof OfflineError;

// ---- machines that stay on ----

const FRESH_MS = 5 * 60_000;
const known = new Map<MachineId, { on: boolean; at: number }>();

/** The machines that stay on and keep their own schedules, asked once and remembered for a few minutes. */
export async function machinesThatStayOn(): Promise<MachineId[]> {
  const found = await Promise.all(
    liveIds()
      .filter(keepsSchedules)
      .map(async (id) => {
        const seen = known.get(id);
        if (seen && Date.now() - seen.at < FRESH_MS) return seen.on ? id : null;
        try {
          const status = await clientOf(id).call("network.status", {});
          const on = staysOn(status.keep_reachable);
          known.set(id, { on, at: Date.now() });
          return on ? id : null;
        } catch {
          return null;
        }
      }),
  );
  return found.filter((id): id is string => !!id);
}

/** For tests and sign-out: forget everything read. */
export function resetSchedules() {
  for (const key of Object.keys(lists)) delete lists[key];
  cacheRead = false;
  generation++;
  known.clear();
  state = { schedules: {}, loaded: false, failed: false };
  listeners.forEach((fn) => fn());
}
