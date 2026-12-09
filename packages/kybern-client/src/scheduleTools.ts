// Agents' schedule tools (`kybern_schedule`, `kybern_schedules_list`, `kybern_schedule_delete`,
// `kybern_schedule_run_now`) and the proposal card `kybern_schedule` opens, as both clients read them.
// Contract: `SCHEDULE_PROPOSAL_TOOL` and `ScheduleProposalInput` in `types.ts`; the daemon side is
// `orchestrator/schedule_tools.rs`.
import {
  SCHEDULE_PROPOSAL_TOOL,
  type ApprovalDecision,
  type ApprovalRequest,
  type JsonValue,
  type ScheduleComputerChoice,
  type ScheduleDraft,
  type ScheduleMachine,
  type ScheduleProposalInput,
  type ScheduleTiming,
} from "./types.ts"
import type { RequestRecord } from "./requestCards.ts"
import { plainTiming, timingPhrase } from "./scheduleFormat.ts"

export type ScheduleToolName = "schedule" | "schedules_list" | "schedule_delete" | "schedule_run_now"

const TOOL_PATTERN = /(?:^|[^a-z0-9])kybern_(schedule|schedules_list|schedule_delete|schedule_run_now)$/

/** The Kybern schedule tool a call ran, under any harness's namespacing. */
export function scheduleTool(name: string): ScheduleToolName | null {
  const match = TOOL_PATTERN.exec(name.toLowerCase())
  return match ? (match[1] as ScheduleToolName) : null
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")
const quoted = (value: string) => `“${value}”`

/** The work-log line for a schedule tool call, from its arguments. */
export function scheduleToolLabel(tool: ScheduleToolName, input: JsonValue, complete: boolean): string {
  const args = record(input)
  const name = text(args?.name)
  switch (tool) {
    case "schedules_list":
      return complete ? "Listed schedules" : "Listing schedules"
    case "schedule_delete":
      return complete ? "Deleted a schedule" : "Deleting a schedule"
    case "schedule_run_now":
      return complete ? "Started a scheduled run" : "Starting a scheduled run"
    case "schedule": {
      if (!text(args?.schedule_id)) {
        if (!complete) return "Proposing a schedule"
        return name ? `Proposed schedule ${quoted(name)}` : "Proposed a schedule"
      }
      const keys = Object.keys(args ?? {}).filter((key) => !["schedule_id", "operation_id", "request_key"].includes(key))
      if (keys.length === 1 && typeof args?.enabled === "boolean") {
        if (args.enabled) return complete ? "Resumed a schedule" : "Resuming a schedule"
        return complete ? "Paused a schedule" : "Pausing a schedule"
      }
      return complete ? "Updated a schedule" : "Updating a schedule"
    }
  }
}

// ---- the proposal card ----

type Approvalish = Pick<ApprovalRequest, "tool_name" | "input">

export function isScheduleProposal(approval: Pick<ApprovalRequest, "tool_name">): boolean {
  return approval.tool_name === SCHEDULE_PROPOSAL_TOOL
}

/** The card's input when the approval is a schedule proposal; null for any other approval or a malformed one. */
export function scheduleProposalInput(approval: Approvalish): ScheduleProposalInput | null {
  if (approval.tool_name !== SCHEDULE_PROPOSAL_TOOL) return null
  const input = record(approval.input)
  const draft = record(input?.draft)
  const words = record(input?.words)
  if (!input || !draft || !words || typeof draft.prompt !== "string" || !record(draft.timing) || !record(draft.machine)) return null
  const word = (key: string) => (typeof words[key] === "string" ? (words[key] as string) : "")
  const computers = Array.isArray(input.computers)
    ? input.computers.flatMap((value): ScheduleComputerChoice[] => {
        const choice = record(value)
        const machine = record(choice?.machine)
        if (!choice || !machine || typeof machine.kind !== "string") return []
        const zone = text(choice.time_zone)
        return [{ machine: machine as unknown as ScheduleMachine, label: text(choice.label), offline: choice.offline === true, ...(zone ? { time_zone: zone } : {}) }]
      })
    : []
  return {
    draft: draft as unknown as ScheduleDraft,
    words: {
      name: word("name"),
      prompt: word("prompt"),
      timing: word("timing"),
      computer: word("computer"),
      project: word("project"),
      agent: word("agent"),
      ...(word("model_name") ? { model_name: word("model_name") } : {}),
      permissions: word("permissions"),
      each_run: word("each_run"),
      if_missed: word("if_missed"),
    },
    next_runs: Array.isArray(input.next_runs) ? input.next_runs.filter((at): at is string => typeof at === "string") : [],
    computers,
  }
}

/** Whether two computer choices name the same computer. */
export function sameScheduleMachine(a: ScheduleMachine, b: ScheduleMachine): boolean {
  if (a.kind !== b.kind) return false
  return a.kind !== "fixed" || (b.kind === "fixed" && a.machine_id === b.machine_id)
}

/**
 * The draft with `choice` as its computer. A choice that carries a zone (nobody set one on purpose) brings the zone of the
 * machine that would keep the schedule; otherwise the zone stays.
 */
export function withScheduleComputer(draft: ScheduleDraft, choice: ScheduleComputerChoice): ScheduleDraft {
  return { ...draft, machine: choice.machine, ...(choice.time_zone ? { time_zone: choice.time_zone } : {}) }
}

const sameTiming = (a: ScheduleTiming, b: ScheduleTiming) => JSON.stringify(plainTiming(a)) === JSON.stringify(plainTiming(b))

/**
 * The card's timing in words for `draft`. The daemon worded the proposal as the agent made it; that stays (naming the draft's
 * zone when a change of computer moved it) until the user changes the timing. A changed timing, and any cron line (the daemon
 * gives its raw text), is worded here like the schedule editor words it.
 */
export function scheduleProposalTiming(input: ScheduleProposalInput, draft: Pick<ScheduleDraft, "time_zone" | "timing">): string {
  const from = input.draft.time_zone
  if (input.draft.timing.kind !== "cron" && sameTiming(draft.timing, input.draft.timing)) {
    const suffix = ` (${from})`
    if (!from || !draft.time_zone || draft.time_zone === from || !input.words.timing.endsWith(suffix)) return input.words.timing
    return `${input.words.timing.slice(0, -suffix.length)} (${draft.time_zone})`
  }
  const timing = plainTiming(draft.timing)
  const words = timingPhrase(timing)
  const phrase = words[0]!.toUpperCase() + words.slice(1)
  // An instant (once, every few hours) is worded in this device's time and runs whatever the zone.
  const zone = timing.kind === "once" || timing.kind === "every_hours" ? "" : draft.time_zone?.trim()
  return zone ? `${phrase} (${zone})` : phrase
}

/**
 * The agent in words with the model by its display name. A daemon that names it already did (`words.model_name`); for an
 * older one, or a catalog it hadn't loaded, `displayName` replaces the model id the words carry.
 */
export function scheduleProposalAgent(input: ScheduleProposalInput, displayName?: string | null): string {
  const words = input.words.agent
  const id = input.draft.model?.trim()
  if (input.words.model_name || !id || !displayName || displayName === id) return words
  return words.split(" · ").map((part) => (part === id ? displayName : part)).join(" · ")
}

/** The answer that saves `draft`: the proposal with the user's edits. */
export function scheduleProposalAnswer(draft: ScheduleDraft): ApprovalDecision {
  return { decision: "submit", response: { draft } as unknown as JsonValue }
}

/** Why the card can't be approved yet, or null. Mirrors the daemon's check. */
export function scheduleProposalProblem(draft: Pick<ScheduleDraft, "prompt">): string | null {
  return draft.prompt.trim() ? null : "Write what the agent should do each time, or decline."
}

export type ScheduleProposalOutcome = "pending" | "approved" | "declined" | "ended"

/** Why the daemon closes a card nobody answered. */
const TURN_ENDED = "turn ended"
const TIMED_OUT = "timed out"

export function scheduleProposalOutcome(decision: ApprovalDecision | null): ScheduleProposalOutcome {
  if (!decision) return "pending"
  if (decision.decision === "deny") return decision.reason === TURN_ENDED || decision.reason === TIMED_OUT ? "ended" : "declined"
  return "approved"
}

/** The draft the answer saved: the submitted one, or the proposal as it was. */
export function scheduleProposalSaved(input: ScheduleProposalInput, decision: ApprovalDecision | null): ScheduleDraft | null {
  if (!decision || decision.decision === "deny") return null
  if (decision.decision === "submit") {
    const draft = record(record(decision.response)?.draft)
    if (draft && typeof draft.prompt === "string") return draft as unknown as ScheduleDraft
  }
  return input.draft
}

/** The one line a settled card leaves in the transcript. `live` is false once the turn is over. */
export function scheduleProposalLine(input: ScheduleProposalInput, decision: ApprovalDecision | null, live = true): string {
  const outcome = scheduleProposalOutcome(decision)
  const name = scheduleProposalSaved(input, decision)?.name || input.draft.name || input.words.name
  switch (outcome === "pending" && !live ? "ended" : outcome) {
    case "pending":
      return `Waiting for you to approve ${quoted(name)}`
    case "approved":
      return `Approved schedule ${quoted(name)}`
    case "declined":
      return `Declined schedule ${quoted(name)}`
    case "ended":
      return "Proposal ended: the agent stopped before you answered"
  }
}

// ---- the card's short forms (header, chips, the settled line) ----

/** The timing in words without its trailing " (zone)": "Every Monday at 08:00 (Asia/Makassar)" → "Every Monday at 08:00". */
export function scheduleTimingWords(words: string): string {
  return words.replace(/\s*\([^()]*\)$/, "").trim()
}

/** A computer as a chip names it: "fedora (this computer)" → "fedora". */
export function scheduleComputerName(label: string): string {
  return label.replace(/\s*\(this computer\)$/i, "").trim() || label
}

/**
 * A computer choice as the reader's device names it. The daemon that asked calls its own machine "(this computer)", which is
 * only true when the reader is at that machine (`askerIsHere`); otherwise the reader's own machine (`hereId`, none on a phone)
 * is the one that says so.
 */
export function scheduleChoiceLabel(choice: Pick<ScheduleComputerChoice, "machine" | "label">, here: { askerIsHere: boolean; hereId?: string | undefined }): string {
  if (choice.machine.kind === "home") return here.askerIsHere ? choice.label : scheduleComputerName(choice.label)
  const name = scheduleComputerName(choice.label)
  return choice.machine.kind === "fixed" && here.hereId && choice.machine.machine_id === here.hereId ? `${name} (this computer)` : name
}

/**
 * The agent's chip: the model and its effort ("Claude Haiku 5.5 · Low"), without the harness (its mark leads the chip) or
 * the account name (named in the editor). `displayName` is as in [`scheduleProposalAgent`].
 */
export function scheduleProposalModel(input: ScheduleProposalInput, displayName?: string | null): string {
  const parts = scheduleProposalAgent(input, displayName).split(" · ")
  parts.shift()
  if (input.draft.provider.instance && input.draft.provider.instance !== "default") parts.shift()
  return parts.join(" · ") || "Default model"
}

/**
 * A zone as people say it: "Makassar time (GMT+8)". Falls back to the id where the runtime can't name an offset.
 */
export function scheduleZoneLabel(zone: string): string {
  const city = (zone.split("/").pop() ?? zone).replace(/_/g, " ")
  try {
    const offset = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "shortOffset" }).formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value
    return offset ? `${city} time (${offset})` : zone
  } catch {
    return zone
  }
}

/** The draft's zone in words when it differs from `viewerZone` (this computer's), else null. */
export function scheduleProposalZone(draft: Pick<ScheduleDraft, "time_zone">, viewerZone?: string): string | null {
  const zone = draft.time_zone?.trim()
  if (!zone || zone === viewerZone) return null
  return scheduleZoneLabel(zone)
}

const lowerFirst = (value: string) => (value ? value[0].toLowerCase() + value.slice(1) : value)

/**
 * The one line a settled card leaves, with its parts: "✓ Scheduled **Morning CI check** · weekdays 9:00 AM", or "Declined
 * schedule “X”". Null while the card is still waiting on a live turn; its words are [`scheduleProposalLine`].
 */
export function scheduleProposalRecord(input: ScheduleProposalInput, decision: ApprovalDecision | null, live = true): RequestRecord | null {
  const outcome = scheduleProposalOutcome(decision)
  const saved = scheduleProposalSaved(input, decision)
  const name = saved?.name || input.draft.name || input.words.name
  if (outcome === "pending" && live) return null
  if (outcome === "approved") {
    const timing = lowerFirst(scheduleTimingWords(scheduleProposalTiming(input, saved ?? input.draft)))
    return { glyph: "check", parts: [{ text: "Scheduled " }, { text: name, strong: true }], ...(timing ? { detail: timing } : {}), tone: "done" }
  }
  if (outcome === "declined") return { glyph: "cross", parts: [{ text: `Declined schedule ${quoted(name)}` }], tone: "declined" }
  return { glyph: "cross", parts: [{ text: scheduleProposalLine(input, decision, false) }], tone: "ended" }
}
