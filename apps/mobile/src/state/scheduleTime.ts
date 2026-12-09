// The numbers behind the schedule's time wheels (`app/schedule-time.tsx`): a time of day as hour, minute and period, a date as a
// day to pick from the coming year, and a one-time schedule's instant. Pure, so the carry between 12- and 24-hour clocks and the
// date's local-time rules are tested (`tests/schedules.test.mjs`).
import { clockLabel } from "../../../../packages/kybern-client/src/scheduleFormat.ts";
import { localParts } from "../../../../packages/kybern-client/src/scheduleDraft.ts";

const pad = (n: number) => String(n).padStart(2, "0");

/** Whether the reader's clock counts to 12 ("9:00 AM") rather than 24 ("09:00"). */
export const twelveHourClock = (): boolean => !clockLabel("13:00").startsWith("13");

export interface TimeParts {
  /** 1–12 on a 12-hour clock, 0–23 on a 24-hour one. */
  hour: number;
  minute: number;
  pm: boolean;
}

/** `HH:MM` as the wheels show it. */
export function splitTime(time: string, twelve: boolean): TimeParts {
  const [h = 9, m = 0] = time.split(":").map(Number);
  const hour24 = Math.min(23, Math.max(0, h));
  const minute = Math.min(59, Math.max(0, m));
  if (!twelve) return { hour: hour24, minute, pm: hour24 >= 12 };
  return { hour: hour24 % 12 === 0 ? 12 : hour24 % 12, minute, pm: hour24 >= 12 };
}

/** The wheels' hour, minute and period back as `HH:MM`. */
export function joinTime(parts: TimeParts, twelve: boolean): string {
  const hour24 = twelve ? (parts.hour % 12) + (parts.pm ? 12 : 0) : parts.hour;
  return `${pad(hour24)}:${pad(parts.minute)}`;
}

export const hourItems = (twelve: boolean) =>
  Array.from({ length: twelve ? 12 : 24 }, (_, i) => {
    const hour = twelve ? i + 1 : i;
    return { value: hour, label: twelve ? String(hour) : pad(hour) };
  });
export const minuteItems = () => Array.from({ length: 60 }, (_, i) => ({ value: i, label: pad(i) }));

const dayLabel = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

/** The coming days a one-time schedule can name, from today: "Today", "Tomorrow", then "Fri, Dec 11". */
export function dayItems(now = new Date(), count = 366): { value: string; label: string }[] {
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    return { value: localParts(day.toISOString()).date, label: i === 0 ? "Today" : i === 1 ? "Tomorrow" : dayLabel.format(day) };
  });
}

/** The instant of a local date and time of day. */
export function onceAt(date: string, time: string): string | null {
  const at = new Date(`${date}T${time}:00`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** The dates the wheel offers, with a one-time schedule's own date kept in the list when it is beyond them or already past. */
export function dayItemsFor(current: string, now = new Date()): { value: string; label: string }[] {
  const items = dayItems(now);
  if (items.some((item) => item.value === current)) return items;
  const at = new Date(`${current}T00:00:00`);
  const own = { value: current, label: Number.isNaN(at.getTime()) ? current : dayLabel.format(at) };
  return current < items[0]!.value ? [own, ...items] : [...items, own];
}
