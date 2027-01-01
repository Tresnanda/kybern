// The words of a run's summary row (`WorkRunRow`): what the agent did between two pieces of narration, as one line.
// Settled calls are counted ("Edited 2 files · ran 3 commands · read 4 files"), the call in flight is the live tail
// ("reading Requests.tsx"), failures are counted apart. Pure, so the copy is tested without a window.
import { joinSummaryPhrases, toolLine, toolSummaryPhrases, toolTarget } from './toolActivity.ts'
import { toolSurface } from './toolSurface.ts'
import type { Block } from './transcript.ts'
import type { ToolCall } from './types.ts'

export interface RunSummary {
  /** Settled work, sentence case; empty while nothing has finished yet. */
  label: string
  /** What is happening now: lower case after a label ("reading Requests.tsx"), sentence case alone. */
  live: string | null
  /** "1 failed": calls that ended in an error (not counted in `label`). */
  failed: string | null
}

export const basename = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** A call's action with its target, or null when it names none. Long commands and queries are cut so a summary stays one line. */
function action(call: ToolCall, complete: boolean, max = Infinity): string | null {
  const activity = toolLine(call, complete)
  const target = toolTarget(call, activity)
  const cut = (text: string) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
  if (target?.kind === 'files') return `${activity.verb} ${basename(target.paths[0]!)}${target.paths.length > 1 ? ` and ${target.paths.length - 1} more` : ''}`
  if (target?.kind === 'command') return `${activity.verb} ${cut(target.command)}`
  if (target?.kind === 'query') return `${activity.verb} for ${cut(target.query)}`
  return null
}

/** The call in flight, in present tense: "Reading Requests.tsx", "Running bun test", "Searching for chunkWork". */
export function liveAction(call: ToolCall): string {
  const named = action(call, false)
  if (named) return named
  const activity = toolLine(call, false)
  return activity.detail ? `${activity.verb} ${activity.detail}` : activity.verb
}

/** What an agent does on its sandbox's screen: "Clicking", "Typing", "Opening localhost:3000". What it types is never part of it.
 *  `held`: a person has the mouse there, so a call that would use it waits. */
export function screenAction(call: ToolCall, held = false): string {
  const tool = toolSurface(call)?.kybernTool
  if (!tool) return liveAction(call)
  if (held && (tool === "act" || tool === "launch")) return "Waiting"
  const fields = (call.input && typeof call.input === "object" && !Array.isArray(call.input) ? call.input : {}) as Record<string, unknown>
  if (tool === "launch") return `Opening ${String(fields.launch).replace(/^https?:\/\//, "").replace(/\/$/, "")}`
  if (tool !== "act") return "Looking at the screen"
  const words: [string, string][] = [["press", "Clicking"], ["click_at", "Clicking"], ["set", "Filling in a field"], ["type", "Typing"], ["scroll", "Scrolling"], ["key", "Pressing a key"]]
  const steps = (Array.isArray(fields.steps) ? fields.steps : []).filter((step) => !!step && typeof step === "object")
  // A batch ends in what it was for: three fields, then a click.
  const does = steps.flatMap((step) => words.find(([action]) => action in (step as object))?.[1] ?? []).at(-1)
  return does ?? "Using the screen"
}

/** What the newest call in flight does, or nothing between two calls. */
export function callInFlight(blocks: readonly Block[], words: (call: ToolCall) => string = liveAction): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (block.kind === 'tool' && !block.complete) return words(block.call)
    // Nothing of an earlier turn still runs.
    if (block.kind === 'user') return null
  }
  return null
}

/** Settled calls that all did one thing ("Read system.css", "Ran bun test"), in past tense: a count only reads well from two. */
function soleAction(calls: readonly ToolCall[]): string | null {
  const first = calls[0] && action(calls[0], true, 48)
  return first && calls.every((call) => action(call, true, 48) === first) ? first : null
}

/** The summary of a run's blocks. `liveThinkingId` is the reasoning still streaming, if it is in this run; `waiting`: the
 *  turn is live with nothing in flight and this run is its newest work (the agent is thinking about what comes next).
 *  `sandbox`: the thread runs in one, so the computer that the agent used is not the reader's. */
export function runSummary(blocks: readonly Block[], liveThinkingId: string | null = null, waiting = false, sandbox = false): RunSummary {
  const settled: { call: ToolCall; complete: boolean; isError: boolean }[] = []
  let failed = 0
  let background = 0
  let thought = false
  let live: string | null = null
  for (const block of blocks) {
    if (block.kind === 'tool') {
      if (block.isError) failed++
      else if (block.complete) settled.push({ call: block.call, complete: true, isError: false })
    } else if (block.kind === 'runtime_task') background++
    else if (block.kind === 'assistant' && block.thinking.trim()) thought = true
  }
  // The newest thing still happening is the tail: a call in flight, or reasoning still streaming.
  for (let i = blocks.length - 1; i >= 0 && live === null; i--) {
    const block = blocks[i]!
    if (block.kind === 'tool' && !block.complete) live = liveAction(block.call)
    else if (block.kind === 'assistant' && block.id === liveThinkingId) live = 'Thinking'
  }
  if (live === null && waiting) live = 'Thinking'
  const sole = soleAction(settled.map((item) => item.call))
  const phrases = sole ? [sole] : toolSummaryPhrases(settled, sandbox)
  if (background > 0) phrases.push(`started ${background} background ${background === 1 ? 'task' : 'tasks'}`)
  const label = phrases.length > 0 ? joinSummaryPhrases(phrases) : !live && !failed ? (thought ? 'Thought' : 'Used tools') : ''
  return {
    label,
    live: live === null ? null : label ? lower(live) : upper(live),
    failed: failed === 0 ? null : label || live ? `${failed} failed` : `${failed} ${failed === 1 ? 'call' : 'calls'} failed`,
  }
}
