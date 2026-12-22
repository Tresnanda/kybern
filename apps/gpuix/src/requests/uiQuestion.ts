// A question asked with a Kybern UI block (`kybern_ask_user` with `ui`; rules in `packages/kybern-client/src/ui/question.ts`).
//
//   RequestStack   useQuestionProbe    runs the block as soon as the question arrives, wherever the reader has scrolled, and
//   │                                  decides where the question shows (`QuestionDrawing`)
//   ├─ block       the block waits in the transcript (`ui/AskBlock.tsx`); the composer stays, and a stub above it says what
//   │              waits while the block is out of view
//   └─ card, both  the plain question card, as for every other question
//
// The session is the block's own, kept in the bounded cache (`ui/session.ts`), so what the reader set in it survives a scroll.
import { useEffect, useSyncExternalStore } from 'react'
import type { UiBlockSession } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { blockAnswer, lateReply, questionBlockKey, questionDrawing, questionUi, typedAnswer, type QuestionDrawing } from '../../../../packages/kybern-client/src/ui/question.ts'
import { uiBlockKey } from '../../../../packages/kybern-client/src/ui/replies.ts'
import type { ApprovalDecision, ApprovalRequest, UserMessage } from '../../../../packages/kybern-client/src/types.ts'
import { problemSentence } from '../problems/sentence.ts'
import { getPaneIds, getPaneState, getState } from '../state.ts'
import { respondApproval } from '../transcript/store.ts'
import { REDUCED_MOTION } from '../ui.tsx'
import { threadHost, type UiAction } from '../ui/host.ts'
import { acquireUiSession, createUiSession, releaseUiSession } from '../ui/session.ts'

/** Where a block is shown, for `kybern.theme` and the tabs it opens. */
export interface BlockPlace { paneId: string; width: number; dark: boolean }

const drawings = new Map<string, QuestionDrawing>()
/** Answers on their way: the block shows them at once, and forgets them when they could not be sent. */
const sending = new Map<string, ApprovalDecision>()
const failures = new Map<string, string>()
const places = new Map<string, { current: BlockPlace }>()
const acted = new Map<string, Set<(kind: UiAction['kind']) => void>>()

const listeners = new Set<() => void>()
const changed = () => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** The block's row says where it is; the question outlives it. */
export const setQuestionPlace = (id: string, place: { current: BlockPlace }) => { places.set(id, place) }

export function listenQuestionActed(id: string, listener: (kind: UiAction['kind']) => void) {
  const set = acted.get(id) ?? new Set()
  acted.set(id, set.add(listener))
  return () => { set.delete(listener); if (!set.size) acted.delete(id) }
}

const isPending = (id: string) => getPaneIds().some(pane => getPaneState(pane).open.pendingApprovals.some(a => a.id === id))
const environment = (id: string) => {
  const place = places.get(id)?.current
  return { dark: place?.dark ?? true, reducedMotion: REDUCED_MOTION, width: place?.width ?? 680 }
}

/** What the block's controls do. A reply answers the question while it waits; later it is a message like any block's. */
export function actInQuestion(approval: ApprovalRequest, action: UiAction) {
  const { id, thread_id: threadId } = approval
  if (action.kind === 'reply' && isPending(id)) void answer(approval, blockAnswer(action, action.node))
  else {
    const host = threadHost({ paneId: places.get(id)?.current.paneId ?? getPaneIds()[0]!, threadId, source: { message_id: questionBlockKey(approval), fence: 0 }, environment: () => environment(id) })
    host.act(action.kind === 'reply' ? { ...lateReply(approval, action), ...(action.node ? { node: action.node } : {}) } : action)
  }
  for (const listener of acted.get(id) ?? []) listener(action.kind)
}

async function answer({ id }: ApprovalRequest, decision: ApprovalDecision) {
  if (sending.has(id)) return
  sending.set(id, decision)
  failures.delete(id)
  changed()
  try { await respondApproval(id, decision) } catch (error) {
    sending.delete(id)
    failures.set(id, problemSentence(error, { action: 'send your answer' }))
    changed()
  }
}

export const skipQuestion = (approval: ApprovalRequest) => void answer(approval, { decision: 'deny' })

/** The answer on its way, and what went wrong with the last one. */
export const useQuestionAnswer = (id: string) => ({
  sending: useSyncExternalStore(subscribe, () => sending.get(id) ?? null),
  error: useSyncExternalStore(subscribe, () => failures.get(id) ?? null),
})
/** The transcript has the outcome: nothing is on its way any more. */
export function settleQuestion(id: string) {
  const had = sending.delete(id)
  if (failures.delete(id) || had) changed()
}

/** The block's session, for the row that draws it and the probe alike. */
export const holdQuestionSession = (approval: ApprovalRequest): UiBlockSession =>
  acquireUiSession(uiBlockKey(questionBlockKey(approval), 0), () => createUiSession({ environment: () => environment(approval.id), act: action => actInQuestion(approval, action) }))
export const dropQuestionSession = (approval: ApprovalRequest, session: UiBlockSession) => releaseUiSession(uiBlockKey(questionBlockKey(approval), 0), session)

/** A block that has drawn nothing by now has lost its turn: the plain card opens and stays. */
const START_MS = 4000

/** Once the plain card has opened it stays, whatever the block does next: the reader may be answering in it. */
export function nextDrawing(before: QuestionDrawing | undefined, now: QuestionDrawing): QuestionDrawing {
  if (now === 'card') return 'card'
  if (now === 'starting') return before ?? 'starting'
  return before === 'card' || before === 'both' ? 'both' : now
}

/** Runs the first waiting question's block and keeps where it shows up to date. One per request stack. */
export function useQuestionProbe(approval: ApprovalRequest | null) {
  const source = questionUi(approval)
  const id = approval?.id
  useEffect(() => {
    if (!approval || !source) return
    const session = holdQuestionSession(approval)
    const set = (now: QuestionDrawing) => {
      const next = nextDrawing(drawings.get(approval.id), now)
      if (drawings.get(approval.id) !== next) { drawings.set(approval.id, next); changed() }
    }
    const read = () => set(questionDrawing(source, session.state()))
    const stop = session.subscribe(read)
    session.update(source, true)
    read()
    const late = setTimeout(() => { if (session.state().status === 'streaming') set('card') }, START_MS)
    return () => { clearTimeout(late); stop(); dropQuestionSession(approval, session) }
  }, [id, source])
}

export const useQuestionDrawing = (approval: ApprovalRequest | null): QuestionDrawing | null =>
  useSyncExternalStore(subscribe, () => drawingOf(approval))

/** Where a waiting question shows; null for any other card. */
export const drawingOf = (approval: ApprovalRequest | null): QuestionDrawing | null =>
  approval && questionUi(approval) ? drawings.get(approval.id) ?? 'starting' : null

/** The block holds the question, so the composer is free: what is typed there answers in words. */
export const answersInBlock = (drawing: QuestionDrawing | null) => drawing === 'block' || drawing === 'starting'

/** The open thread's question that waits in its block, if any. */
export function pendingBlockQuestion(threadId: string): ApprovalRequest | null {
  const open = getState().open
  if (open.thread?.id !== threadId) return null
  return open.pendingApprovals.find(approval => answersInBlock(drawingOf(approval))) ?? null
}

/** A message typed while the block waits answers it. Words only: anything else goes as a message. */
export function replyToQuestion(approval: ApprovalRequest, message: UserMessage): Promise<void> | null {
  const decision = typedAnswer(message)
  return decision && respondApproval(approval.id, decision)
}
