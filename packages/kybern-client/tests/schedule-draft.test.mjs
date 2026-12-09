import assert from "node:assert/strict"
import test from "node:test"

const { exampleTiming, firstLine, missedDefault, parseDraftParam, encodeDraftParam, sanitizeDraft, scheduleTitle, staysOn, timeOf, timingFor, SCHEDULE_EXAMPLES } = await import("../src/scheduleDraft.ts")
const { summaryParts } = await import("../src/scheduleFormat.ts")

const NOW = new Date(2026, 11, 9, 8, 0)

test("a When choice carries the time of day over and starts from sensible defaults", () => {
  const weekly = { kind: "weekly", days: [2, 4], time: "07:30" }
  assert.deepEqual(timingFor("daily", weekly, NOW), { kind: "daily", time: "07:30" })
  assert.deepEqual(timingFor("weekdays", weekly, NOW), { kind: "weekly", days: [1, 2, 3, 4, 5], time: "07:30" })
  assert.deepEqual(timingFor("days", weekly, NOW), { kind: "weekly", days: [2, 4], time: "07:30" })
  assert.deepEqual(timingFor("days", { kind: "daily", time: "10:00" }, NOW), { kind: "weekly", days: [1], time: "10:00" })
  assert.deepEqual(timingFor("cron", weekly, NOW), { kind: "cron", expr: "30 7 * * 1-5" })
  assert.deepEqual(timingFor("cron", { kind: "cron", expr: "0 * * * *" }, NOW), { kind: "cron", expr: "0 * * * *" })
  const hours = timingFor("every_hours", { kind: "every_hours", hours: 6, from: "x" }, NOW)
  assert.deepEqual([hours.hours, hours.from], [6, NOW.toISOString()])
  const once = timingFor("once", weekly, NOW)
  const at = new Date(once.at)
  assert.deepEqual([at.getDate(), at.getHours(), at.getMinutes()], [10, 7, 30])
  assert.equal(timeOf({ kind: "every_hours", hours: 2, from: "" }), "09:00")
})

test("what a missed run does: clock times skip, intervals and one-time runs catch up once", () => {
  for (const kind of ["daily", "weekly", "cron"]) assert.equal(missedDefault(kind), "skip")
  for (const kind of ["once", "every_hours"]) assert.equal(missedDefault(kind), "run_once")
})

test("an unnamed schedule is listed under its prompt's first line", () => {
  assert.equal(firstLine("\n  \n  Check CI\nthen more"), "Check CI")
  assert.equal(scheduleTitle({ name: " Nightly ", prompt: "x" }), "Nightly")
  assert.equal(scheduleTitle({ name: "", prompt: "\nCheck CI\n" }), "Check CI")
  assert.equal(scheduleTitle({ name: "", prompt: "  " }), "Untitled schedule")
})

test("an interval example starts counting from now; the others stay as written", () => {
  assert.equal(SCHEDULE_EXAMPLES.length, 3)
  const interval = SCHEDULE_EXAMPLES.find((e) => e.timing.kind === "every_hours")
  assert.equal(exampleTiming(interval.timing, NOW).from, NOW.toISOString())
  assert.deepEqual(exampleTiming(SCHEDULE_EXAMPLES[0].timing, NOW), SCHEDULE_EXAMPLES[0].timing)
})

test("a draft in a route param keeps only known fields of the right shape", () => {
  const draft = {
    name: "CI",
    prompt: "Check CI",
    project_id: "p1",
    provider: { kind: "claude-code", instance: "work" },
    model: "m",
    permission_mode: "auto",
    machine: { kind: "fixed", machine_id: "fedora", name: "fedora" },
    timing: { kind: "weekly", days: [3, 1, 3], time: "09:00" },
    thread_policy: "continue",
    missed: "skip",
  }
  const back = parseDraftParam(encodeDraftParam(draft))
  assert.deepEqual(back.timing, { kind: "weekly", days: [1, 3], time: "09:00" })
  assert.deepEqual({ ...back, timing: undefined }, { ...draft, timing: undefined })
  assert.deepEqual(parseDraftParam(["{\"name\":\"a\"}"]), { name: "a" })
})

test("an untrusted param never gets past the editor as bad data", () => {
  assert.deepEqual(parseDraftParam(undefined), {})
  assert.deepEqual(parseDraftParam("not json"), {})
  assert.deepEqual(parseDraftParam("x".repeat(40_001)), {})
  const bad = sanitizeDraft({
    name: 5,
    permission_mode: "root",
    thread_policy: "sometimes",
    missed: "never",
    machine: { kind: "fixed" },
    provider: { kind: 1 },
    timing: { kind: "daily", time: "25:00" },
    enabled: true,
    extra: "x",
  })
  assert.deepEqual(bad, {})
  assert.equal(sanitizeDraft({ timing: { kind: "every_hours", hours: 0 } }).timing, undefined)
  assert.equal(sanitizeDraft({ timing: { kind: "weekly", days: [7], time: "09:00" } }).timing, undefined)
  assert.equal(sanitizeDraft({ timing: { kind: "cron", expr: "  " } }).timing, undefined)
  assert.equal(sanitizeDraft({ timing: { kind: "once", at: "soon" } }).timing, undefined)
  assert.equal(sanitizeDraft({ name: "x".repeat(500) }).name.length, 200)
})

test("a machine stays on when keeping it reachable is on and something runs it", () => {
  assert.equal(staysOn(null), false)
  assert.equal(staysOn({ enabled: false, registered: true }), false)
  assert.equal(staysOn({ enabled: true }), false)
  assert.equal(staysOn({ enabled: true, registered: true }), true)
  assert.equal(staysOn({ enabled: true, external: {} }), true)
})

test("the summary on a phone never says this computer", () => {
  const draft = { enabled: true, missed: "skip", timing: { kind: "daily", time: "09:00" }, machine: { kind: "fixed", machine_id: "fedora", name: "fedora" } }
  const next = new Date(2026, 11, 10, 9, 0).toISOString()
  const phone = summaryParts({ draft, machine: "fedora", keeper: undefined, next, phone: true, now: NOW })
  assert.match(phone.detail, /fedora keeps the timer\. If fedora is off or asleep then/)
  assert.doesNotMatch(phone.detail, /this computer/)
  const desktop = summaryParts({ draft, machine: "fedora", keeper: undefined, next, now: NOW })
  assert.match(desktop.detail, /keeps the timer, so this computer can sleep\./)
  const any = summaryParts({ draft: { ...draft, machine: { kind: "any" } }, machine: "x", keeper: undefined, projectName: "kybern", next, phone: true, now: NOW })
  assert.match(any.detail, /The first online computer that has kybern runs it\./)
  assert.equal(summaryParts({ draft: { ...draft, enabled: false }, machine: "fedora", next: null, phone: true, now: NOW }).headline, "Paused")
})

test("days are listed in plain English without Intl.ListFormat, which the phone's engine lacks", async () => {
  const { timingPhrase } = await import("../src/scheduleFormat.ts")
  const phrase = (days) => timingPhrase({ kind: "weekly", days, time: "09:00" })
  assert.match(phrase([1]), /^every Monday at /)
  assert.match(phrase([1, 3]), /^every Monday and Wednesday at /)
  assert.match(phrase([1, 3, 5]), /^every Monday, Wednesday, and Friday at /)
})
