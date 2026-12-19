// The context meter's view model (the composer's ring and its popover) and how its numbers read.
import { tokenCount } from './report.ts'

export interface ContextView {
  /** The model's context window, in tokens. */
  window: number
  /**
   * Tokens in the context as of the latest report. Null when it isn't known: right after a compaction, until the
   * next turn reports the new size. Never the size from before the compaction.
   */
  used: number | null
  /** True when `used` is null because the context was just compacted. */
  compacted: boolean
  /** The context size, in tokens, at which the agent compacts on its own; null when it doesn't or it isn't known. */
  autoCompactAt: number | null
  /**
   * The latest turn, summed over its requests, in tokens: `input` includes cache reads and writes, `cachedInput` is
   * the part read from the cache, `output` includes reasoning. Null until a turn reports them.
   */
  lastTurn: { input: number; cachedInput: number; output: number } | null
}

export type ContextTone = 'normal' | 'warning' | 'critical'

export interface ContextFigures {
  /** Share of the window in use, 0-100; null when unknown. */
  percent: number | null
  /** Where the agent compacts, as a share of the window (0-1), for the tick; null when not known or past the window. */
  tick: number | null
  tone: ContextTone
  /** "142,312 of 200,000 tokens", or for an unknown size "Compacted. The new size shows after the next turn." */
  caption: string
  /** Where the agent compacts, "167k", or null. */
  compactAt: string | null
  /** "1.2M in, 96% cached · 8.4k out", or null. */
  lastTurn: string | null
}

/** Warning from 80%, critical from 95%, as the ring (`glyphTone`). */
export function contextTone(percent: number | null): ContextTone {
  if (percent === null) return 'normal'
  return percent >= 95 ? 'critical' : percent >= 80 ? 'warning' : 'normal'
}

export function contextFigures(view: ContextView): ContextFigures {
  const percent = view.used === null ? null : Math.max(0, Math.min(100, view.used / view.window * 100))
  const tick = view.autoCompactAt !== null && view.autoCompactAt > 0 && view.autoCompactAt < view.window ? view.autoCompactAt / view.window : null
  const caption = view.used !== null
    ? `${view.used.toLocaleString('en-US')} of ${view.window.toLocaleString('en-US')} tokens`
    : view.compacted ? 'Compacted. The new size shows after the next turn.' : 'Shows after the next turn.'
  const turn = view.lastTurn
  const cached = turn && turn.input > 0 ? Math.round(turn.cachedInput / turn.input * 100) : null
  return {
    percent,
    tick,
    tone: contextTone(percent),
    caption,
    compactAt: tick !== null ? tokenCount(view.autoCompactAt!) : null,
    lastTurn: turn ? `${tokenCount(turn.input)} in${cached !== null && cached > 0 ? `, ${cached}% cached` : ''} · ${tokenCount(turn.output)} out` : null,
  }
}
