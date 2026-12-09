// Writing a schedule (#297), on the phone and anywhere else a schedule is edited: the timing a "When" choice starts with, what
// a run that can't happen does by default, the empty page's examples, and the draft a link can carry into the editor.
// Pure; the words are in `scheduleFormat.ts` and where a schedule lives is in `scheduleHomes.ts`.
import type { Preset } from "./scheduleFormat.ts";
import type {
  PermissionMode,
  ProviderInstance,
  ScheduleDraft,
  ScheduleMachine,
  ScheduleMissed,
  ScheduleThreadPolicy,
  ScheduleTiming,
} from "./types.ts";

const pad = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD` and `HH:MM` of an instant. */
export function localParts(iso: string): { date: string; time: string } {
  const at = new Date(iso);
  return { date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`, time: `${pad(at.getHours())}:${pad(at.getMinutes())}` };
}

/** The time of day a timing runs at, for carrying it over to another choice. */
export function timeOf(timing: ScheduleTiming): string {
  if (timing.kind === "daily" || timing.kind === "weekly") return timing.time;
  if (timing.kind === "once") return localParts(timing.at).time;
  return "09:00";
}

/** The timing a "When" choice starts with, carrying the time of day over. */
export function timingFor(preset: Preset, from: ScheduleTiming, now = new Date()): ScheduleTiming {
  const time = timeOf(from);
  switch (preset) {
    case "once": {
      const at = new Date(now.getTime() + 86_400_000);
      const [hour, minute] = time.split(":").map(Number);
      at.setHours(hour ?? 9, minute ?? 0, 0, 0);
      return { kind: "once", at: at.toISOString() };
    }
    case "every_hours":
      return { kind: "every_hours", hours: from.kind === "every_hours" ? from.hours : 1, from: now.toISOString() };
    case "daily":
      return { kind: "daily", time };
    case "weekdays":
      return { kind: "weekly", days: [1, 2, 3, 4, 5], time };
    case "days":
      return { kind: "weekly", days: from.kind === "weekly" ? from.days : [1], time };
    case "cron":
      return { kind: "cron", expr: from.kind === "cron" ? from.expr : `${Number(time.slice(3, 5))} ${Number(time.slice(0, 2))} * * 1-5` };
  }
}

/** T3 Code's rule as the default: clock times skip what was missed, intervals and one-time runs catch up once. */
export function missedDefault(kind: ScheduleTiming["kind"]): ScheduleMissed {
  return kind === "daily" || kind === "weekly" || kind === "cron" ? "skip" : "run_once";
}

/** The prompt's first line: the name a schedule without one is listed under. */
export function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean)
      ?.slice(0, 120) ?? ""
  );
}

/** The name a schedule is listed under. */
export const scheduleTitle = (schedule: { name: string; prompt: string }): string => schedule.name.trim() || firstLine(schedule.prompt) || "Untitled schedule";

/** Three ready-made schedules for the empty list: each opens a new schedule with its name, prompt and timing filled in. */
export const SCHEDULE_EXAMPLES: readonly { name: string; prompt: string; timing: ScheduleTiming }[] = [
  { name: "Morning CI check", prompt: "Check last night’s CI runs and open an issue for each new failure.", timing: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" } },
  { name: "Dependency updates", prompt: "Update outdated dependencies, run the tests, and open a pull request if they pass.", timing: { kind: "weekly", days: [1], time: "07:30" } },
  { name: "Triage new issues", prompt: "Label new issues, close duplicates, and tell me about anything urgent.", timing: { kind: "every_hours", hours: 4, from: "" } },
];

/** An example's timing as it opens: an interval starts counting from now. */
export function exampleTiming(timing: ScheduleTiming, now = new Date()): ScheduleTiming {
  return timing.kind === "every_hours" ? { ...timing, from: now.toISOString() } : timing;
}

// ---- a draft carried by a link ----
//
// The editor opens prefilled from a route param, so a card that offers "Open in editor" (an agent proposing a schedule)
// needs nothing but the draft: `encodeDraftParam` on one side, `parseDraftParam` in the editor. The param is untrusted
// text: only known fields of the right shape are taken, and the rest is left to the editor's defaults.

const POLICIES: readonly ScheduleThreadPolicy[] = ["continue", "new_each", "fresh_session"];
const MISSED: readonly ScheduleMissed[] = ["run_once", "skip"];
const MODES: readonly PermissionMode[] = ["supervised", "accept-edits", "auto", "full-access"];

const isText = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is string => isText(value) && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const isInstant = (value: unknown): value is string => isText(value) && !Number.isNaN(new Date(value).getTime());

function timingOf(value: unknown): ScheduleTiming | undefined {
  const t = value as Record<string, unknown> | null;
  if (!t || typeof t !== "object") return undefined;
  switch (t.kind) {
    case "once":
      return isInstant(t.at) ? { kind: "once", at: t.at } : undefined;
    case "every_hours":
      return typeof t.hours === "number" && Number.isInteger(t.hours) && t.hours >= 1 && t.hours <= 168
        ? { kind: "every_hours", hours: t.hours, from: isInstant(t.from) ? t.from : new Date().toISOString() }
        : undefined;
    case "daily":
      return isTime(t.time) ? { kind: "daily", time: t.time } : undefined;
    case "weekly":
      return isTime(t.time) && Array.isArray(t.days) && t.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        ? { kind: "weekly", days: [...new Set(t.days as number[])].sort(), time: t.time }
        : undefined;
    case "cron":
      return isText(t.expr) && t.expr.trim() ? { kind: "cron", expr: t.expr } : undefined;
  }
  return undefined;
}

function machineOf(value: unknown): ScheduleMachine | undefined {
  const m = value as Record<string, unknown> | null;
  if (!m || typeof m !== "object") return undefined;
  if (m.kind === "home" || m.kind === "any") return { kind: m.kind };
  if (m.kind === "fixed" && isText(m.machine_id) && m.machine_id) return { kind: "fixed", machine_id: m.machine_id, name: isText(m.name) ? m.name : m.machine_id };
  return undefined;
}

function providerOf(value: unknown): ProviderInstance | undefined {
  const p = value as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || !isText(p.kind) || !p.kind) return undefined;
  return { kind: p.kind, instance: isText(p.instance) && p.instance ? p.instance : "default" } as ProviderInstance;
}

/** The parts of a draft that survive a trip through a link. */
export type DraftParam = Partial<Omit<ScheduleDraft, "enabled">>;

/** The fields of an untrusted object that make a valid part of a draft. Anything else is dropped. */
export function sanitizeDraft(value: unknown): DraftParam {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return {};
  const out: DraftParam = {};
  if (isText(v.name)) out.name = v.name.slice(0, 200);
  if (isText(v.prompt)) out.prompt = v.prompt.slice(0, 20_000);
  if (isText(v.project_id) && v.project_id) out.project_id = v.project_id;
  const provider = providerOf(v.provider);
  if (provider) out.provider = provider;
  if (isText(v.model) && v.model) out.model = v.model;
  if (isText(v.effort) && v.effort) out.effort = v.effort;
  if (isText(v.permission_mode) && (MODES as readonly string[]).includes(v.permission_mode)) out.permission_mode = v.permission_mode as PermissionMode;
  const machine = machineOf(v.machine);
  if (machine) out.machine = machine;
  const timing = timingOf(v.timing);
  if (timing) out.timing = timing;
  if (isText(v.time_zone)) out.time_zone = v.time_zone;
  if (isText(v.thread_policy) && (POLICIES as readonly string[]).includes(v.thread_policy)) out.thread_policy = v.thread_policy as ScheduleThreadPolicy;
  if (isText(v.missed) && (MISSED as readonly string[]).includes(v.missed)) out.missed = v.missed as ScheduleMissed;
  return out;
}

/** A draft as a route param. */
export const encodeDraftParam = (draft: DraftParam): string => JSON.stringify(sanitizeDraft(draft));

/** A route param back into a draft; nothing valid in it gives an empty draft. */
export function parseDraftParam(raw: string | string[] | undefined): DraftParam {
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (!text || text.length > 40_000) return {};
  try {
    return sanitizeDraft(JSON.parse(text));
  } catch {
    return {};
  }
}

// ---- machines that stay on ----

/** A machine's `network.status.keep_reachable`: it stays reachable, so a schedule kept there runs while other computers sleep. */
export function staysOn(reachable: { enabled?: boolean; registered?: boolean; running?: boolean; external?: unknown } | null | undefined): boolean {
  return !!reachable?.enabled && (!!reachable.registered || !!reachable.running || !!reachable.external);
}
