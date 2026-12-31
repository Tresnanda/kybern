// A thread that moved here with "Continue on another machine" reads as one conversation: what was said on the other
// machine becomes ordinary turns (`history` arrives as one block), and the hand-off message the agent got becomes one
// line, "Moved from MacBook Pro to fedora". Pure functions; nothing here changes what is stored or what the agent sees.
import type { Block, TurnGroup } from '../../../../packages/kybern-client/src/transcript.ts'
import type { HistoryItem, UserMessage } from '../../../../packages/kybern-client/src/types.ts'

type HistoryBlock = Extract<Block, { kind: 'history' }>
type AssistantBlock = Extract<Block, { kind: 'assistant' }>
export interface MoveLine { from: string; /** Null: the machine this thread is on. */ to: string | null }

const CARRIED = 'moved:'
/** A turn that ran on another machine: this one has no diff, checkpoint or cost for it. */
export const isCarriedTurn = (turnId: string) => turnId.startsWith(CARRIED)

/** The machine a hand-off message came from, or null for a message a person wrote (`move_message`, `handoff_note`). */
export function handoffFrom(message: UserMessage): string | null {
  const text = message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')
  // A long note loses its end when the thread moves again, so its opening counts too.
  return /\n---\nContinued from "[\s\S]*" on (.+?): kybern:\/\/\S+\n[\s\S]*the original thread is now read-only and this one carries on from it\.\s*$/.exec(text)?.[1]
    ?? /^# Hand-off: .*\n\nThis work started on (.+?) \(thread "/.exec(text)?.[1]
    ?? null
}

/** The call a one-line summary ("Bash: cargo test") stands for, so it draws like any other. The first argument is all that travelled. */
function carriedInput(name: string, text: string): Record<string, string> {
  const value = text.startsWith(`${name}: `) ? text.slice(name.length + 2) : ''
  if (!value) return {}
  const key = /^(read|write|edit|multiedit|notebook)/i.test(name) ? 'file_path'
    : /grep|glob|search_files/i.test(name) ? 'pattern'
    : /fetch/i.test(name) ? 'url'
    : /search/i.test(name) ? 'query'
    : /^(bash|shell|exec|command|run)/i.test(name) ? 'command'
    : 'description'
  return { [key]: value }
}

const lines = new WeakMap<TurnGroup, MoveLine>()
/** The "Moved from …" line that stands in for this turn's message, if it is a hand-off. */
export const moveLineOf = (group: TurnGroup): MoveLine | null => lines.get(group) ?? null

const older = new WeakMap<TurnGroup, HistoryBlock>()
/** The history this turn opens, when its oldest messages stayed behind (a very long thread). */
export const olderElsewhere = (group: TurnGroup): HistoryBlock | null => older.get(group) ?? null

const carried = new WeakMap<HistoryBlock, TurnGroup[]>()
/** The turns of the other machine, built once per block so rows, scroll anchors and Markdown keep their identity. */
export function carriedTurns(block: HistoryBlock): TurnGroup[] {
  const known = carried.get(block)
  if (known) return known
  const turns: TurnGroup[] = []
  let items: HistoryItem[] = []
  const flush = () => { if (items.length) turns.push(carriedTurn(block, turns.length, items)); items = [] }
  for (const item of block.items) {
    if (item.role === 'user') flush()
    items.push(item)
  }
  flush()
  // It moved before: each older line leads to the machine the next one left.
  let to = block.fromMachineName
  for (const turn of [...turns].reverse()) {
    const from = turn.user && handoffFrom(turn.user.message)
    if (from) { lines.set(turn, { from, to }); to = from }
  }
  if (block.omitted > 0 && turns[0]) older.set(turns[0], block)
  carried.set(block, turns)
  return turns
}

function carriedTurn(block: HistoryBlock, index: number, items: HistoryItem[]): TurnGroup {
  const turnId = `${CARRIED}${block.id}:${index}`
  const work: Block[] = []
  let user: TurnGroup['user'] = null
  let at = block.at
  items.forEach((item, i) => {
    at = item.at ?? at
    const base = { id: `${turnId}:${i}`, turnId, at, seq: block.seq }
    if (item.role === 'user') user = { ...base, kind: 'user', message: { parts: [{ type: 'text', text: item.text }] } }
    else if (item.role === 'assistant') work.push({ ...base, kind: 'assistant', origin: { kind: 'root' }, messageId: base.id, segment: 0, text: item.text, thinking: '', complete: true })
    else if (item.role === 'tool') {
      const name = item.tool || item.text.split(':', 1)[0]!
      work.push({ ...base, kind: 'tool', origin: { kind: 'root' }, call: { id: base.id, name, input: carriedInput(name, item.text) }, stream: '', output: null, isError: false, complete: true })
    } else work.push({ ...base, kind: 'notice', level: 'info', text: item.text })
  })
  const last = work.map((entry) => entry.kind).lastIndexOf('assistant')
  const answer = last < 0 ? null : work.splice(last, 1)[0] as AssistantBlock
  const started = Date.parse(items[0]!.at ?? '') || Date.parse(at)
  return {
    turnId, user, images: [], work, answer, liveTextId: null, liveThinkingId: null, approvals: [], reverted: null, running: false,
    end: {
      kind: 'turn_end', id: `${turnId}:end`, turnId, at, seq: block.seq, stopReason: 'completed', costUsd: null, error: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      durationMs: Math.max(0, (Date.parse(at) || started) - started), terminalMessageId: answer?.messageId ?? null,
    },
  }
}

const without = new WeakMap<TurnGroup, TurnGroup | null>()
/** The turn that only holds the history, without it; null when nothing else is in it. */
function withoutHistory(group: TurnGroup): TurnGroup | null {
  let rest = without.get(group)
  if (rest === undefined) {
    const work = group.work.filter((block) => block.kind !== 'history')
    rest = group.user || group.answer || work.length || group.markers?.length ? { ...group, work } : null
    without.set(group, rest)
  }
  return rest
}

/** The thread's turns with the other machine's in front. An ordinary thread gets its own array back. */
export function withCarriedTurns(turns: TurnGroup[], moved: boolean): TurnGroup[] {
  if (!moved) return turns
  return turns.flatMap((group) => {
    const history = group.work.filter((block): block is HistoryBlock => block.kind === 'history')
    const own = history.length ? withoutHistory(group) : group
    if (own?.user && !lines.has(own)) {
      const from = handoffFrom(own.user.message)
      if (from) lines.set(own, { from, to: null })
    }
    return [...history.flatMap(carriedTurns), ...(own ? [own] : [])]
  })
}
