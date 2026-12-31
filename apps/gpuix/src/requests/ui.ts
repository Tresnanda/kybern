// The interaction state of the one card on screen: the highlighted row, whether the decline note is open, the choice in
// flight and its error. Module state, because digits and arrows also arrive from the composer (`Composer.tsx`), which is
// not a child of the card. Keyed by approval id; an answered card's entry goes with it (`forgetCardUi`).
import { useSyncExternalStore } from 'react'

export interface CardUi {
  highlight: number
  /** The decline note field is open. */
  note: boolean
  /** The row number being sent, or null. */
  sending: number | null
  error: string
  /** The clamped command, diff or plan shows in full. */
  expanded: boolean
}

const IDLE: CardUi = { highlight: 0, note: false, sending: null, error: '', expanded: false }
const cards = new Map<string, CardUi>()
const listeners = new Set<() => void>()

/** A card's starting state when it differs from `IDLE` (a default answer highlighted first, or none at all). Stable objects, so
 *  `useSyncExternalStore` sees the same snapshot until the first patch. */
const starts = new Map<string, CardUi>()
export function setCardStart(id: string, start: Partial<CardUi>) {
  const current = starts.get(id)
  if (!current || Object.entries(start).some(([key, value]) => current[key as keyof CardUi] !== value)) starts.set(id, { ...IDLE, ...start })
}

export const getCardUi = (id: string): CardUi => cards.get(id) ?? starts.get(id) ?? IDLE

export function patchCardUi(id: string, patch: Partial<CardUi>) {
  cards.set(id, { ...getCardUi(id), ...patch })
  for (const listener of listeners) listener()
}

export function forgetCardUi(id: string) {
  starts.delete(id)
  if (cards.delete(id)) for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useCardUi = (id: string): CardUi => useSyncExternalStore(subscribe, () => getCardUi(id))

/** Composers with text in them (by draft key): a card that arrives while someone is typing never takes focus. */
const typing = new Set<string>()
export function setComposerEmpty(draftKey: string, empty: boolean) { if (empty) typing.delete(draftKey); else typing.add(draftKey) }
export const someoneIsTyping = (): boolean => typing.size > 0

/** Moves keyboard focus to the card on screen (↑ ↓ in the empty composer). Set by the card's root while it is mounted. */
let focusRoot: (() => void) | null = null
/** Returns the unregister; a card that leaves after the next one arrived (its exit runs on) leaves the newer one registered. */
export const registerCardFocus = (focus: () => void) => {
  focusRoot = focus
  return () => { if (focusRoot === focus) focusRoot = null }
}
export const focusCard = () => focusRoot?.()

/** A delegated agent's card on screen, by the thread whose composer stands under it: what its keys do and how it takes focus. */
export interface AgentCardKeys {
  id: string
  key: (key: string) => boolean
  focus: () => void
}
const agentCards = new Map<string, AgentCardKeys>()
/** The agent's card the last key from the composer went to. Return goes there only then, so a stray one answers nothing. */
let answering: string | null = null
export function registerAgentCard(threadId: string, card: AgentCardKeys): () => void {
  agentCards.set(threadId, card)
  return () => {
    if (agentCards.get(threadId) === card) agentCards.delete(threadId)
    if (answering === card.id) answering = null
  }
}
export const hasAgentCard = (threadId: string) => agentCards.has(threadId)
/**
 * A key from the empty composer of `threadId` for the agent's card above it: digits choose and ↑ ↓ take the keyboard over, as on
 * the thread's own card; Return then goes on with what was chosen. Esc stays the thread's: it is about its own turn.
 */
export function agentCardKey(threadId: string, key: string): boolean {
  const card = agentCards.get(threadId)
  if (!card || !/^([1-9]|up|down|enter)$/.test(key)) return false
  if (key === 'enter' && answering !== card.id) return false
  if (key === 'up' || key === 'down') card.focus()
  if (!card.key(key)) return false
  answering = card.id
  return true
}
/** Text went into the composer: Return is the message's again. */
export const leaveAgentCard = () => { answering = null }

/** Key handlers of cards that are not built from `approvalCard` rows (sign-in, permission): the empty composer routes digits,
 *  ↑ ↓ and Esc to the card on screen through them, as it does through `handleCardKey`. Keyed by approval id. */
const cardKeys = new Map<string, (key: string) => boolean>()
export function registerCardKeys(approvalId: string, handler: (key: string) => boolean): () => void {
  cardKeys.set(approvalId, handler)
  return () => { if (cardKeys.get(approvalId) === handler) cardKeys.delete(approvalId) }
}
export const cardKeyHandler = (approvalId: string) => cardKeys.get(approvalId)
