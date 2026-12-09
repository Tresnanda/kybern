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
} from "./types.ts"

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
        return [{ machine: machine as unknown as ScheduleMachine, label: text(choice.label), offline: choice.offline === true }]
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
