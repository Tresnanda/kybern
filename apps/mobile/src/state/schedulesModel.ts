// Schedules on the phone (#297), as rules: which machine a schedule lives on, what the list says about it, where a new or
// changed one is sent. The phone is a client, never a machine, so every schedule is listed under the real id of the machine
// that keeps it (the desktop's "this computer" does not exist here) and "Runs on" always names a machine. Pure, so the
// rules are tested alone (`tests/schedules.test.mjs`); the store that reads the machines is `schedules.ts`.
import {
  holderMachine,
  homeFor,
  listedProject,
  listKey,
  machineOn,
  moveOffer,
  projectOn,
  viewMachine,
  type ListedSchedule,
  type Machines,
  type ProjectCopies,
} from "../../../../packages/kybern-client/src/scheduleHomes.ts";
import { sanitizeDraft, scheduleTitle } from "../../../../packages/kybern-client/src/scheduleDraft.ts";
import { sameScheduleMachine } from "../../../../packages/kybern-client/src/scheduleTools.ts";
import { plainTiming, timingShort, whenLabel } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import type { MachineId, ProjectId, ScheduleComputerChoice, ScheduleDraft, ScheduleMachine } from "../../../../packages/kybern-client/src/types.ts";

export type { ListedSchedule, Machines, ProjectCopies };

/** What the editor and the list need to know of a machine. */
export interface MachineFacts {
  machineId: MachineId;
  name: string;
  /** Reachable now. */
  live: boolean;
}

/** The machines as `scheduleHomes.ts` reads them: the phone has no machine of its own, so nothing is "local". */
export const phoneMachines = (keeps: (machineId: MachineId) => boolean): Machines => ({ keeps });

const byName = (machines: readonly MachineFacts[], id: MachineId) => machines.find((m) => m.machineId === id)?.name ?? "that machine";

// ---- the list ----

export interface ScheduleGroup {
  machineId: MachineId;
  name: string;
  /** The machine is away: its schedules are its last list, read-only. */
  offline: boolean;
  schedules: ListedSchedule[];
}

/** Newest first by creation, as the desktop lists them. */
export const newestFirst = (list: readonly ListedSchedule[]): ListedSchedule[] => [...list].sort((a, b) => b.created_at.localeCompare(a.created_at));

/**
 * The list the page shows: one group per machine in the machines' own order, the schedules each machine keeps, narrowed to one
 * project when `project` names it (a project as the phone lists it, whichever machine's checkout the schedule uses). A machine
 * with nothing to show has no group, and a machine the phone no longer knows keeps no rows.
 */
export function groupSchedules(
  schedules: Readonly<Record<string, ListedSchedule>>,
  machines: readonly MachineFacts[],
  options: { project?: ProjectId | null; projects: readonly ProjectCopies[] },
): ScheduleGroup[] {
  const groups: ScheduleGroup[] = [];
  for (const machine of machines) {
    const own = Object.values(schedules).filter((s) => s.holder === machine.machineId);
    const shown = options.project ? own.filter((s) => listedProject(s.project_id, s.holder, [...options.projects]) === options.project) : own;
    // A machine whose list the phone couldn't read now is away, even while its status still says online (the paired
    // computer can't report itself gone).
    const away = !machine.live || (own.length > 0 && own.every((s) => s.unavailable));
    if (shown.length) groups.push({ machineId: machine.machineId, name: machine.name, offline: away, schedules: newestFirst(shown) });
  }
  return groups;
}

/** Every project the phone lists, with each machine's checkout of it, for the rules in `scheduleHomes.ts`. */
export function projectCopiesOf(projects: readonly { primary: { project: { id: ProjectId } }; instances: readonly { machineId: MachineId; project: { id: ProjectId } }[] }[]): ProjectCopies[] {
  return projects.map((logical) => ({
    listed: logical.primary.project.id,
    copies: logical.instances.map((i) => ({ machineId: i.machineId, projectId: i.project.id })),
  }));
}

export interface ScheduleRow {
  title: string;
  /**
   * Two lines: how often and where ("Weekdays at 9:00 AM · kybern", plus "on fedora" when another machine runs it), then the
   * next run ("Next tomorrow 9:00 AM") or "Paused". A schedule on a machine that is away keeps only the first line.
   */
  subtitle: string;
  /** The last run's trouble, in the danger tone: "Last run didn’t start · Claude is signed out". */
  failure?: string;
  /** Kept on a machine that is away. */
  unavailable: boolean;
  /** Switched off: the row's title goes quiet. */
  paused: boolean;
}

/** The first sentence of a run's reason, cut to something a row can show. */
function short(reason: string, max = 120): string {
  const flat = reason.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** "Today 9:00 AM" → "today 9:00 AM", so it reads inside "Next …"; a weekday or a date keeps its capital. */
const inSentence = (label: string) => label.replace(/^(Today|Tomorrow)\b/, (word) => word.toLowerCase());

/** What the list says about a schedule. `machineName` is the machine that keeps it, `projectName` its project as listed. */
export function scheduleRow(schedule: ListedSchedule, ctx: { machineName: string; projectName?: string; machineNameOf?: (id: MachineId) => string | undefined; now?: Date }): ScheduleRow {
  const now = ctx.now ?? new Date();
  const title = scheduleTitle(schedule);
  const where =
    schedule.machine.kind === "any"
      ? "any computer"
      : schedule.machine.kind === "fixed" && schedule.machine.machine_id !== schedule.holder
        ? (ctx.machineNameOf?.(schedule.machine.machine_id) ?? schedule.machine.name)
        : "";
  const how = [timingShort(plainTiming(schedule.timing)), ctx.projectName, where && `on ${where}`].filter(Boolean).join(" · ");
  if (schedule.unavailable) return { title, subtitle: how, unavailable: true, paused: !schedule.enabled };
  const next = !schedule.enabled ? "Paused" : schedule.next_run_at ? `Next ${inSentence(whenLabel(schedule.next_run_at, now))}` : schedule.timing.kind === "once" ? "Done" : "";
  const last = schedule.last_run;
  const failure = last?.outcome === "failed" ? `${last.thread_id ? "Last run failed" : "Last run didn’t start"}${last.reason ? ` · ${short(last.reason)}` : ""}` : undefined;
  return { title, subtitle: next ? `${how}\n${next}` : how, ...(failure ? { failure } : {}), unavailable: false, paused: !schedule.enabled };
}

/** The thread to open from a schedule: its kept thread, else the last run's. */
export function openableThread(schedule: ListedSchedule): { threadId: string; machineId: MachineId } | null {
  const kept = schedule.thread_id;
  if (kept) return { threadId: kept, machineId: schedule.thread_machine_id || schedule.holder };
  const last = schedule.last_run;
  if (last?.thread_id && (last.outcome === "started" || last.outcome === "failed")) return { threadId: last.thread_id, machineId: last.machine_id || schedule.holder };
  return null;
}

/** A run's own thread, for the history list. */
export function runThread(run: { thread_id?: string | null; machine_id?: string; outcome: string }, holder: MachineId): { threadId: string; machineId: MachineId } | null {
  return run.thread_id && (run.outcome === "started" || run.outcome === "failed") ? { threadId: run.thread_id, machineId: run.machine_id || holder } : null;
}

// ---- the editor ----

/** The schedule as the editor shows it: its project as listed, Runs on as a machine (the phone has no "this computer"). */
export function draftOf(schedule: ListedSchedule, projects: readonly ProjectCopies[], machines: readonly MachineFacts[], m: Machines): ScheduleDraft {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    project_id: listedProject(schedule.project_id, schedule.holder, [...projects]),
    provider: schedule.provider,
    model: schedule.model ?? null,
    effort: schedule.effort ?? null,
    permission_mode: schedule.permission_mode ?? null,
    machine: viewMachine(schedule.machine, schedule.holder, m, (id) => machines.find((x) => x.machineId === id)?.name),
    timing: schedule.timing,
    time_zone: schedule.time_zone,
    thread_policy: schedule.thread_policy,
    missed: schedule.missed,
    enabled: schedule.enabled,
  };
}

export type Plan<T> = ({ ok: true } & T) | { ok: false; reason: string };

const noProject = (name: string) => `${name} doesn’t have this project. Add it there, or choose another project.`;

/**
 * Where a new schedule is made. A machine that keeps its own schedules and runs it keeps it too; any other schedule is made on
 * the first reachable machine (the order given: the computer the phone is at first) that has the project, and that machine hands
 * it on or asks the machine it runs on to start its runs, as it does for the desktop.
 */
export function planCreate(input: {
  draft: ScheduleDraft;
  projects: readonly ProjectCopies[];
  machines: readonly MachineFacts[];
  /** Reachable machines in the order to try. */
  order: readonly MachineId[];
  m: Machines;
}): Plan<{ machineId: MachineId; draft: ScheduleDraft }> {
  const { draft, projects, machines, order, m } = input;
  const projectsList = [...projects];
  const live = (id: MachineId) => machines.find((x) => x.machineId === id)?.live ?? false;
  if (draft.machine.kind === "fixed" && !live(draft.machine.machine_id)) {
    const name = byName(machines, draft.machine.machine_id);
    return { ok: false, reason: `${name} is offline. Choose another computer, or try again when it’s back.` };
  }
  const keeper = homeFor(draft.machine, undefined, m);
  if (keeper) {
    const project = projectOn(draft.project_id, keeper, m, projectsList);
    if (!project) return { ok: false, reason: noProject(byName(machines, keeper)) };
    return { ok: true, machineId: keeper, draft: { ...draft, project_id: project, machine: { kind: "home" } } };
  }
  for (const id of order) {
    if (!live(id)) continue;
    const project = projectOn(draft.project_id, id, m, projectsList);
    if (project) return { ok: true, machineId: id, draft: { ...draft, project_id: project } };
  }
  return { ok: false, reason: "No computer that is online has this project. Choose another project, or try again when one is back." };
}

/** What saving an edited schedule does: change it where it lives, or move it to the machine that should keep it now. */
export type SavePlan = { kind: "update"; machineId: MachineId; draft: ScheduleDraft } | { kind: "move"; machineId: MachineId; to: MachineId; draft: ScheduleDraft };

/**
 * The draft goes out in the terms of the machine it is sent to; Runs on that reads the same as before stays as stored ("home" on
 * fedora is fedora). Only a change of Runs on moves a schedule; one made before machines kept their own moves with its Move button.
 */
export function planSave(input: {
  schedule: ListedSchedule;
  draft: ScheduleDraft;
  projects: readonly ProjectCopies[];
  machines: readonly MachineFacts[];
  m: Machines;
}): Plan<{ plan: SavePlan }> {
  const { schedule, draft, projects, machines, m } = input;
  const project = projectOn(draft.project_id, schedule.holder, m, [...projects]);
  if (!project) return { ok: false, reason: noProject(byName(machines, schedule.holder)) };
  const before = draftOf(schedule, projects, machines, m).machine;
  const sameMachine = JSON.stringify(draft.machine) === JSON.stringify(before);
  const body: ScheduleDraft = { ...draft, project_id: project, machine: sameMachine ? schedule.machine : draft.machine };
  const home = sameMachine ? schedule.holder : homeFor(draft.machine, schedule.holder, m);
  if (home === schedule.holder) return { ok: true, plan: { kind: "update", machineId: schedule.holder, draft: body } };
  const to = holderMachine(home, m);
  if (!machines.find((x) => x.machineId === to)?.live) return { ok: false, reason: `${byName(machines, to)} is offline. Choose another computer, or try again when it’s back.` };
  return { ok: true, plan: { kind: "move", machineId: schedule.holder, to, draft: body } };
}

/**
 * The machine to offer as the one that keeps the timer: for a schedule made before its machine kept its own, that machine; for
 * "any computer" one that stays on, unless the schedule is on one already.
 */
export function moveTarget(input: { schedule: ListedSchedule; m: Machines; online: (id: MachineId) => boolean; alwaysOn?: readonly MachineId[] }): MachineId | null {
  const { schedule, m, online, alwaysOn = [] } = input;
  const direct = moveOffer(schedule, m, online);
  if (direct) return direct;
  if (schedule.unavailable || schedule.machine.kind !== "any") return null;
  if (alwaysOn.includes(schedule.holder)) return null;
  return alwaysOn.find((id) => id !== schedule.holder) ?? null;
}

/** The machine whose agents a schedule can use: the one it runs on, else the one that keeps it. */
export const agentMachine = (machine: ScheduleMachine, holder: MachineId | undefined, fallback: MachineId | undefined): MachineId | undefined =>
  machine.kind === "fixed" ? machine.machine_id : (holder ?? fallback);

/** "Runs on" choices: every machine, then any computer. */
export function runsOnChoices(machines: readonly MachineFacts[]): { machine: ScheduleMachine; title: string; detail: string; live: boolean }[] {
  return [
    ...machines.map((m) => ({
      machine: { kind: "fixed", machine_id: m.machineId, name: m.name } as ScheduleMachine,
      title: m.name,
      detail: m.live ? "Online · runs there" : "Offline now · runs are skipped while it’s away",
      live: m.live,
    })),
    { machine: { kind: "any" } as ScheduleMachine, title: "Any computer that’s online", detail: "The first online computer that has the project", live: true },
  ];
}

// ---- an agent's schedule proposal ----
//
// The card and the editor it opens speak for the machine whose agent asked: the proposal's project is that machine's own id and
// "home" is that machine. The phone has no "this computer", so the editor starts from the machine named and the project as listed,
// and the answer goes back in the terms of the machine that asked (`scheduleTools.ts` builds the answer itself).

/** A computer's name as the card words it on a phone: the daemon calls its own machine "this computer", and a phone is none. */
export const proposalComputerLabel = (label: string): string => label.replace(/\s*\(this computer\)$/, "");

/** The proposal's draft (or the part a link carries) as the editor starts from it: its project as listed, and "this computer" as the machine that asked. */
export function proposalLink<T extends { project_id?: ProjectId; machine?: ScheduleMachine }>(link: T, keeper: MachineFacts, projects: readonly ProjectCopies[]): T {
  return {
    ...link,
    ...(link.project_id ? { project_id: listedProject(link.project_id, keeper.machineId, [...projects]) } : {}),
    ...(link.machine?.kind === "home" ? { machine: { kind: "fixed", machine_id: keeper.machineId, name: keeper.name } as ScheduleMachine } : {}),
  };
}

/**
 * The editor's draft as the answer to the card. The machine that asked keeps the project under its own id, and it reads its own
 * name as "home". A project the phone doesn't know stays as the proposal had it.
 */
export function proposalAnswerDraft(input: { draft: ScheduleDraft; proposedProject?: ProjectId; keeper: MachineFacts; projects: readonly ProjectCopies[]; m: Machines }): Plan<{ draft: ScheduleDraft }> {
  const { draft, proposedProject, keeper, projects, m } = input;
  const project = projectOn(draft.project_id, keeper.machineId, m, [...projects]) ?? (draft.project_id === proposedProject ? proposedProject : null);
  if (!project) return { ok: false, reason: noProject(keeper.name) };
  return { ok: true, draft: { ...draft, project_id: project, machine: machineOn(draft.machine, keeper.machineId, m, () => undefined) } };
}

/**
 * The zone a proposal takes when the editor's Runs on changes to `view`: the zone its card gave that computer (nobody set one on
 * purpose), or `null` to keep the zone it has. The card's computers are in the terms of the machine that asked.
 */
export function proposalZone(view: ScheduleMachine, keeper: MachineId, computers: readonly ScheduleComputerChoice[], m: Machines): string | null {
  const asked = machineOn(view, keeper, m, () => undefined);
  return computers.find((choice) => choice.time_zone && sameScheduleMachine(choice.machine, asked))?.time_zone ?? null;
}

/** The card's computers that carry a zone, as the route param that takes them to the editor. */
export const encodeComputersParam = (computers: readonly ScheduleComputerChoice[]): string =>
  JSON.stringify(computers.filter((choice) => choice.time_zone).map((choice) => ({ machine: choice.machine, time_zone: choice.time_zone })));

/** The route param back into computers; anything that isn't a computer with a zone is dropped. */
export function parseComputersParam(raw: string | string[] | undefined): ScheduleComputerChoice[] {
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (!text || text.length > 20_000) return [];
  try {
    const list: unknown = JSON.parse(text);
    if (!Array.isArray(list)) return [];
    return list.flatMap((item): ScheduleComputerChoice[] => {
      const machine = sanitizeDraft({ machine: item?.machine }).machine;
      return machine && typeof item?.time_zone === "string" && item.time_zone ? [{ machine, label: "", time_zone: item.time_zone }] : [];
    });
  } catch {
    return [];
  }
}

export { listKey };
