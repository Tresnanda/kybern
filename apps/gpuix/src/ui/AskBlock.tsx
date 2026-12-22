// A question asked with a block, where the agent asked it (state and rules: `requests/uiQuestion.ts`).
//
//   AskBlock
//   ├─ UiBlockView   the block; its controls answer the question
//   ├─ WaitingBar    while it waits: who waits, the countdown of a deadline, Skip. Folds away with the answer
//   └─ Outcome       afterwards, only what the block itself cannot show: "Skipped", what the reader typed, a default
//
// A block that cannot be drawn leaves the plain row any question has; the plain card above the composer takes the answer.
import { memo, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { questionBlockKey, questionDrawing, questionOutcome, questionReplies, questionUi, QUESTION_COPY } from '../../../../packages/kybern-client/src/ui/question.ts'
import { defaultOption, questionDeadline, requestRecord } from '../../../../packages/kybern-client/src/requestCards.ts'
import type { Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { ApprovalRequest } from '../../../../packages/kybern-client/src/types.ts'
import type { UiBlockSession, UiBlockState } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { questionsFor } from '../../../../packages/kybern-client/src/userInput.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { Button } from '../kit/Button.tsx'
import { Collapse } from '../motion/kit.tsx'
import { observeElementBounds } from '../native/layout.ts'
import { DeadlineHint, usePauseController } from '../requests/Deadline.tsx'
import { agentName } from '../requests/model.ts'
import { followThreadProgress, useRequestProgress } from '../requests/progress.ts'
import { WaitForMe } from '../requests/Question.tsx'
import { onKeystroke } from '../requests/typingGuard.ts'
import { registerCardFocus, registerCardKeys } from '../requests/ui.ts'
import { actInQuestion, dropQuestionSession, holdQuestionSession, listenQuestionActed, setQuestionPlace, settleQuestion, skipQuestion, useQuestionAnswer, useQuestionDrawing } from '../requests/uiQuestion.ts'
import { registerAnswerReveal, setAnswerOnScreen, useWaitingBar, WaitingTile } from '../requests/VisualAnswer.tsx'
import { useApp, usePaneAccess } from '../state.ts'
import { T } from '../transcript/glyphs.ts'
import { RequestRecordRow } from '../transcript/RequestRecord.tsx'
import { answererNow, WorkRows, type RowContext } from '../transcript/rows.tsx'
import { useRowOnScreen } from '../transcript/Window.tsx'
import { Label, useTheme } from '../ui.tsx'
import { takesMessages } from './host.ts'
import { useBlockReplies } from './replies.ts'
import { useBlockPlace, useBlockSession, UiBlockView } from './UiBlock.tsx'

export type AskedBlock = Extract<Block, { kind: 'approval' }>
/** Whether a request in the transcript is a question asked with a block. */
export const isAsked = (block: Block): boolean => block.kind === 'approval' && !block.auto && !!questionUi(block.approval)

const IDLE: UiBlockState = { status: 'streaming', revision: 0, nodes: [], animating: false }
const never = () => () => {}
const useSessionState = (session: UiBlockSession | null) =>
  useSyncExternalStore(session ? session.subscribe.bind(session) : never, () => session?.state() ?? IDLE)

/** This much of the block in view is enough to know what waits. */
const IN_VIEW = 160

export const AskBlock = memo(function AskBlock({ block, ctx }: { block: AskedBlock; ctx: RowContext }) {
  const { approval, decision } = block
  const { threadId } = ctx
  const id = approval.id
  const source = questionUi(approval) ?? ''
  const waiting = !decision
  const { ref, width, live } = useBlockPlace()
  setQuestionPlace(id, live)
  const { session, ref: loop } = useBlockSession(source, true, () => holdQuestionSession(approval), held => dropQuestionSession(approval, held), [id])
  const state = useSessionState(session)
  const drawing = useQuestionDrawing(waiting ? approval : null)
  const { sending } = useQuestionAnswer(id)
  useEffect(() => { if (decision) settleQuestion(id) }, [id, decision])

  const from = useMemo(() => ({ message_id: questionBlockKey(approval), fence: 0 }), [id])
  const later = useBlockReplies(threadId, from)
  const replies = useMemo(() => questionReplies(approval, decision ?? sending, later), [approval, decision, sending, later])
  const canReply = useApp(s => takesMessages(s.open.thread?.id === threadId ? s.open.thread : s.threads.find(thread => thread.id === threadId)))
  const provider = useApp(s => s.open.thread?.provider.kind)
  const record = decision ? requestRecord(approval, decision, true, undefined, block.answeredBy && answererNow(block.answeredBy)) : null
  const outcome = later ? null : questionOutcome(decision, agentName(provider), block.answeredBy)

  // Where the block is, for the stub above the composer and its Show; ↑ in the empty composer moves into the block, Esc back.
  const renderer = useGpuixRequired(), pane = usePaneAccess()
  const root = useRef<PublicInstance | null>(null)
  const rowShown = useRowOnScreen()
  const inView = useRef(false)
  const drawn = state.status === 'ready'
  useEffect(() => {
    if (!waiting || !drawn || !root.current) return
    const node = root.current
    const reveal = () => (renderer as { scrollIntoView?: (id: number) => void }).scrollIntoView?.(node.id)
    const stops = [
      observeElementBounds(renderer, node, ({ rect, clippedRect }) => {
        inView.current = !!rect && (clippedRect?.height ?? 0) >= Math.min(IN_VIEW, rect.height / 4)
        setAnswerOnScreen(id, inView.current)
      }),
      registerAnswerReveal(id, reveal),
      registerCardFocus(() => { if (!inView.current) reveal(); renderer.focusNextWithin?.(node.id) }),
      registerCardKeys(id, key => key === 'up' || key === 'down'),
      () => setAnswerOnScreen(id, false),
    ]
    return () => { for (const stop of stops) stop() }
  }, [renderer, id, waiting, drawn])
  useEffect(() => { if (waiting && drawn) setAnswerOnScreen(id, rowShown && inView.current) }, [rowShown])

  const deadline = waiting ? questionDeadline(approval) : null
  const phase = useRequestProgress(id)?.phase
  const pause = usePauseController(id, !!deadline && phase !== 'held')
  useEffect(() => deadline ? followThreadProgress(threadId) : undefined, [id, !!deadline])
  // Whoever types in the composer is answering.
  const touch = useRef(pause.touch)
  touch.current = pause.touch
  useEffect(() => deadline ? onKeystroke(() => touch.current()) : undefined, [id, !!deadline])

  // The bar arrives with the block, in place: only its leaving is animated, so Skip never moves under a click.
  const bar = waiting && !sending && drawn && drawing !== 'both' && drawing !== 'card'
  const barred = useRef(false)
  if (bar) barred.current = true

  const act = useMemo(() => actInQuestion.bind(null, approval), [approval])
  const acted = useMemo(() => listenQuestionActed.bind(null, id), [id])
  if (questionDrawing(source, state) === 'card') return <WorkRows blocks={[block]} ctx={ctx} />
  return <div ref={node => { ref.current = node; loop.current = node; root.current = node }} testId="ask-block" data-status={waiting ? 'waiting' : 'settled'}
    onMouseDown={pause.touch} onKeyDown={e => { pause.touch(); if (waiting && e.key === 'escape') focusThreadComposer(pane.id) }}
    style={{ display: 'flex', flexDirection: 'column', minWidth: 0, marginTop: 10, marginBottom: 12 }}>
    {session && <UiBlockView session={session} width={width} source={source} threadId={threadId} act={act} onActed={acted} streaming={waiting && state.status === 'streaming'} replies={replies} canReply={waiting || canReply} outcomeBelow={!!record} />}
    {barred.current && <Collapse open={bar}><WaitingBar approval={approval} agent={agentName(provider)} /></Collapse>}
    {record ? <div style={{ display: 'flex', minWidth: 0, marginTop: 6 }}><RequestRecordRow approval={approval} decision={decision} record={record} /></div> : outcome && <Outcome {...outcome} />}
  </div>
})

function WaitingBar({ approval, agent }: { approval: ApprovalRequest; agent: string }) {
  const t = useTheme(), surface = useWaitingBar()
  const { error } = useQuestionAnswer(approval.id)
  const title = QUESTION_COPY.waiting(agent)
  return <div testId="ask-block-waiting" role="group" aria-label={title} style={{ ...surface, marginTop: 10 }}>
    <WaitingTile icon={T.question} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={13} lineHeight={18} weight={600} truncate>{title}</Label>
      {error ? <Label color={t.red} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{error}</Label> : <Countdown approval={approval} />}
    </div>
    <Button size="sm" variant="ghost" testId="ask-block-skip" style={{ height: 28 }} onClick={() => skipQuestion(approval)}>{QUESTION_COPY.skip}</Button>
  </div>
}

/** What happens when nobody answers, and Wait for me. Nothing without a deadline. */
export function Countdown({ approval }: { approval: ApprovalRequest }) {
  const deadline = questionDeadline(approval)
  if (!deadline) return null
  const questions = questionsFor(approval)
  const at = questions.length === 1 ? defaultOption(deadline, questions[0]!) : -1
  return <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
    <DeadlineHint approvalId={approval.id} deadline={deadline} chosen={at >= 0 ? questions[0]!.options[at]!.label : null} />
    <WaitForMe approvalId={approval.id} disabled={false} />
  </div>
}

function Outcome({ kind, text }: { kind: 'replied' | 'ended'; text: string }) {
  const t = useTheme()
  return <div testId="ask-block-outcome" style={{ display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0, marginTop: 10 }}>
    {kind === 'replied' && <svg source={T.check} style={{ width: 14, height: 14, flexShrink: 0, marginTop: 2, color: t.textSecondary }} />}
    <Label color={t.textSecondary} size={13} lineHeight={18} style={{ whiteSpace: 'normal', flexShrink: 1, minWidth: 0, userSelect: 'text' }}>{text}</Label>
  </div>
}
