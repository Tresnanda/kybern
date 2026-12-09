// The schedule words the restyled cards and editor show: the next runs in one line, a time zone as people say it, and a
// cron line that only names days and a time read as words.
import assert from "node:assert/strict"
import test from "node:test"

const { nextRunsLine, plainTiming, zoneLabel } = await import("../src/scheduleFormat.ts")

const NOW = new Date(2026, 11, 9, 8, 0) // a Wednesday
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString()
const clock = (hour, minute = 0) => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(2026, 0, 1, hour, minute))
const weekday = (day) => new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date(2026, 11, day))

test("runs at one time of day name their days once", () => {
  assert.equal(nextRunsLine([at(10, 9), at(11, 9), at(14, 9)], NOW), `Next: tomorrow, ${weekday(11)}, ${weekday(14)} at ${clock(9)}`)
})

test("runs on one day name the day once", () => {
  assert.equal(nextRunsLine([at(9, 14, 43), at(9, 15, 43), at(9, 16, 43), at(9, 17, 43)], NOW), `Next: today at ${clock(14, 43)}, ${clock(15, 43)}, ${clock(16, 43)}`)
})

test("mixed runs say each day and time, and no runs say nothing", () => {
  assert.equal(nextRunsLine([at(9, 23), at(10, 3)], NOW), `Next: today ${clock(23)}, tomorrow ${clock(3)}`)
  assert.equal(nextRunsLine([], NOW), "")
})

test("a zone reads as its city and offset, never the IANA id", () => {
  const winter = new Date(Date.UTC(2026, 0, 15, 12))
  assert.equal(zoneLabel("Asia/Makassar", winter), "Makassar time (GMT+8)")
  assert.equal(zoneLabel("America/New_York", winter), "New York time (GMT−5)")
  assert.equal(zoneLabel("Asia/Kolkata", winter), "Kolkata time (GMT+5:30)")
  assert.equal(zoneLabel("Etc/UTC", winter), "UTC")
  assert.equal(zoneLabel("Mars/Olympus_Mons", winter), "Olympus Mons time")
  assert.equal(zoneLabel("", winter), "")
})

const input = {
  draft: { name: "Morning CI check", prompt: "Check CI", timing: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" } },
  words: { name: "Morning CI check" },
}

test("plainTiming reads a day-and-time cron line and leaves anything more alone", () => {
  assert.deepEqual(plainTiming({ kind: "cron", expr: "30 8 * * 1-5" }), { kind: "weekly", days: [1, 2, 3, 4, 5], time: "08:30" });
  assert.deepEqual(plainTiming({ kind: "cron", expr: "0 18 * * *" }), { kind: "daily", time: "18:00" });
  assert.deepEqual(plainTiming({ kind: "cron", expr: "0 9 * * 1,5,7" }), { kind: "weekly", days: [0, 1, 5], time: "09:00" });
  for (const expr of ["*/15 * * * *", "0 9 1 * *", "0 9 * * MON", "0 */4 * * *", "0 9 * *"]) {
    assert.deepEqual(plainTiming({ kind: "cron", expr }), { kind: "cron", expr });
  }
  const weekly = { kind: "weekly", days: [1], time: "09:00" };
  assert.equal(plainTiming(weekly), weekly);
});
