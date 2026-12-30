// Requests that wait on the reader, stacked on the composer like the desktop's
// `ComposerPanelStack` (`views/Thread.tsx`): tool approvals with their
// consent variants, blocking user-input questions (`UserInputPanel`,
// `QuestionSteps`) and non-blocking async questions (`AsyncQuestionPanel`).
// Copy, choices and the RPCs (`approvals.respond`, `threads.answer`,
// `threads.interrupt`) are the desktop's.
import { useEffect, useMemo, type ReactNode } from 'react'
import { useAfter } from '../dock/loading.tsx'
import { questionDeadline } from '../../../../packages/kybern-client/src/requestCards.ts'
import { isUserInput, connectorApproval } from '../../../../packages/kybern-client/src/userInput.ts'
import { isElementPick, pickRequestInput } from '../../../../packages/kybern-client/src/pickRequest.ts'
import { secretRequestInput } from '../../../../packages/kybern-client/src/secretRequest.ts'
import { scheduleProposalInput } from '../../../../packages/kybern-client/src/scheduleTools.ts'
import { mcpProposalInput } from '../../../../packages/kybern-client/src/mcpProposals.ts'
import { McpProposalPanel } from '../requests/McpProposal.tsx'
import { ScheduleProposalPanel } from '../requests/ScheduleProposal.tsx'
import { briefProposalInput, leadGitCardInput, noteChangesProposalInput, settingsProposalInput } from '../../../../packages/kybern-client/src/coordinatorCards.ts'
import type { ApprovalRequest, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { PanelEnter, PanelPresence } from '../requests/Panel.tsx'
import { SecretRequestPanel } from '../requests/Secret.tsx'
import { ProvisionRequestPanel } from '../requests/Provision.tsx'
import { SandboxEnvPanel, SandboxSetupPanel } from '../requests/Sandbox.tsx'
import { sandboxEnvCardInput, sandboxSetupCardInput } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { provisionCardInput } from '../../../../packages/kybern-client/src/provision.ts'
import { isVisualAnswerCard, useAnswerOnScreen, useVisualAnswerStub, VisualAnswerStub, WaitingStub } from '../requests/VisualAnswer.tsx'
import { answersInBlock, useQuestionDrawing, useQuestionProbe } from '../requests/uiQuestion.ts'
import { QUESTION_COPY, type QuestionDrawing } from '../../../../packages/kybern-client/src/ui/question.ts'
import { agentName } from '../requests/model.ts'
import { Countdown } from '../ui/AskBlock.tsx'
import { T } from './glyphs.ts'
import { PickRequestPanel } from '../requests/Pick.tsx'
import { ActivityPanels, useRequestActivity } from '../requests/Activity.tsx'
import { ComposerTray, trayVisible } from '../requests/ComposerTray.tsx'
import { loadQueue, useComposer } from '../composer/store.ts'
import { useSandboxAgents } from '../sandboxes/agents.ts'
import { useSandboxQueue } from '../sandboxes/waiting.ts'
import { useSurfacedRequests } from '../requests/surfaced.ts'
import { OwnerLine, RequestOwnerScope, type RequestOwner } from '../requests/Owner.tsx'
import { CardShell, Hints, RequestHeader } from '../requests/Card.tsx'
import { Button } from '../kit/Button.tsx'
import { openThread } from '../nav/history.ts'
import type { SurfacedRequest } from '../../../../packages/kybern-client/src/surfacedRequests.ts'
import { CoordinatorCard, TidyNotesCard } from '../coordinator/Cards.tsx'
import { useTidyOffer } from '../coordinator/tidy.ts'
import { ApprovalCard } from '../requests/ApprovalCard.tsx'
import { AsyncQuestionPanel, splitQuestion, UserInputPanel } from '../requests/Question.tsx'
import { isRowCard } from '../requests/actions.ts'
import { loginRequestInput, permissionRequestInput, promptRequestInput } from '../../../../packages/kybern-client/src/requestCards.ts'
import { LoginRequestPanel } from '../requests/Login.tsx'
import { PromptRequestPanel } from '../requests/Prompt.tsx'
import { PermissionRequestPanel } from '../requests/Permission.tsx'
import { actOnRequest, useRequestProgress } from '../requests/progress.ts'
import { forgetCardHold, useCardHold } from '../requests/typingGuard.ts'
import { TypingHint } from '../requests/TypingHint.tsx'
import { threadProvider } from '../requests/actions.ts'
import { useApp, usePaneAccess } from '../state.ts'
import { Label, ThemeScope, useTheme } from '../ui.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, frostQuietTheme, useGlass } from '../platform/glass.ts'

const EMPTY: never[] = []
/** `--composer-radius` (1.2rem). */
const RADIUS = 19.2

/** Whether the first pending request replaces the composer input (`hideInput`) once it is shown: not while the reader is
 *  typing, when it waits for a pause (`requests/typingGuard.ts`). */
export function useBlockingRequest(): boolean {
  const approval = useApp((s) => (s.selectedId ? s.open.pendingApprovals[0] ?? null : null))
  const phase = useRequestProgress(approval?.id ?? '')?.phase
  const drawing = useQuestionDrawing(approval)
  const takes = !!approval && takesComposer(approval, phase, drawing)
  const held = useCardHold(takes ? approval.id : null)
  return takes && !held
}

/** A question that waits in its block (`drawing`) leaves the composer to type an answer in. */
const takesComposer = (a: ApprovalRequest, phase?: string, drawing: QuestionDrawing | null = null) => !answersInBlock(drawing) && ((isUserInput(a) && !connectorApproval(a)) || ownForm(a, phase))

/** Cards that are their own closed form: the secret and password prompts, an agent's schedule proposal, a pick of a file, image or window (an element pick is
 *  a choice card and keeps the composer), the Coordinator's proposals, and the sign-in card while it takes a pasted code. */
const closedPick = (a: ApprovalRequest) => { const pick = pickRequestInput(a); return !!pick && !isElementPick(pick.kind) }
const ownForm = (a: ApprovalRequest, phase?: string) =>
  !!secretRequestInput(a) || !!scheduleProposalInput(a) || !!mcpProposalInput(a) || !!provisionCardInput(a) || !!sandboxEnvCardInput(a) || !!sandboxSetupCardInput(a) || !!promptRequestInput(a) || closedPick(a) || !!briefProposalInput(a) || !!settingsProposalInput(a) || !!noteChangesProposalInput(a) || (phase === 'paste_code' && !!loginRequestInput(a))

const STUB_AFTER_MS = 250

/** The open thread's pending approval or question, or nothing. */
export function ThreadRequests() {
  const threadId = useApp((s) => s.selectedId)
  return threadId ? <RequestStack key={threadId} threadId={threadId} /> : null
}

function RequestStack({ threadId }: { threadId: string }) {
  const pane = usePaneAccess()
  const pending = useApp((s) => s.open.pendingApprovals ?? EMPTY)
  const questions = useApp((s) => s.open.pendingQuestions ?? EMPTY)
  const sandboxStage = useApp((s) => s.open.thread?.sandbox?.stage)
  const running = useApp((s) => s.open.thread?.status === 'running' || s.open.thread?.status === 'awaiting-approval')
  const everyQueued = useComposer((d) => d.queued[threadId] ?? EMPTY)
  // A message that waits for its sandbox stands in the conversation, not here (`sandboxes/waiting.ts`).
  const queued = useSandboxQueue(threadId, everyQueued)
  // The next message's turn can start in the same update that ends the one before it (a sandbox sends both at once): `running` never drops then.
  const next = everyQueued[0]?.id
  const started = useApp((s) => !!next && s.open.blocks.some((block) => block.kind === 'user' && block.id === next))
  useEffect(() => {
    if (!pane.frozen) void loadQueue(threadId)
  }, [threadId, running, started, sandboxStage, pane.frozen])
  const first = pending[0] ?? null
  // A waiting visual is answered under its figure; it takes this slot only while the figure is out of view.
  const stub = useVisualAnswerStub(first)
  // So is a question with a block, once the block draws and unless nothing in it can answer (`requests/uiQuestion.ts`).
  useQuestionProbe(first)
  const drawing = useQuestionDrawing(first)
  const inBlock = answersInBlock(drawing)
  const shown = useAnswerOnScreen(inBlock ? first!.id : null)
  // The transcript scrolls a new block into view: the stub waits for that, so it is not up for the first frames.
  const away = useAfter(drawing === 'block' && !shown, STUB_AFTER_MS)
  const arrived = first && ((isVisualAnswerCard(first) && !stub) || (inBlock && !away)) ? null : first
  const phase = useRequestProgress(arrived?.id ?? '')?.phase
  // A card that would take the composer waits while the reader types: the hint stands in for it until they pause.
  const takes = !!arrived && takesComposer(arrived, phase, drawing)
  const held = useCardHold(takes ? arrived.id : null)
  const approval = held ? null : arrived
  useCardHoldEffects(arrived, held)
  // A delegated agent's request waits here after the thread's own ones, answered on the agent's own thread (`requests/surfaced.ts`).
  const surfaced = useSurfacedRequests(threadId)
  const delegated = !approval && !questions[0] && !held ? surfaced[0] ?? null : null
  const waiting = pending.length + surfaced.length
  const activity = useRequestActivity(threadId)
  const sandboxes = useSandboxAgents(threadId)
  // Subagents, agents in sandboxes, background tasks, helpers and queued follow-ups share one tray (`ComposerTray`) in this surface.
  const tray = { threadId, subagents: activity.strip?.rows ?? EMPTY, tasks: activity.active, helpers: activity.helpers, queued, sandboxes }
  const showTray = trayVisible(tray)
  const request = !!(approval || questions[0] || delegated)
  // The Coordinator's offer to tidy outdated notes: a card above the composer while nothing else waits on the reader.
  const projectId = useApp((s) => s.open.thread?.id === threadId ? s.open.thread.coordinator_project_id : null)
  const [tidy, setTidy] = useTidyOffer(projectId)
  const showTidy = !!projectId && !!tidy?.offer && !request && !held
  const visible = !!(request || held || activity.visible || showTray || showTidy)
  const closed = !!approval && takesComposer(approval, phase, drawing)
  return (
    <PanelPresence show={visible}>{waiting > 1 && <QueueSlivers count={waiting} />}<StackedPanel closed={closed}>
      {/* `t-panel-enter`: each request rises into the stack as it arrives. */}
      <ActivityPanels threadId={threadId} data={activity} />
      <PanelPresence show={showTray}><PanelEnter><ComposerTray data={tray} divided={request} /></PanelEnter></PanelPresence>
      <PanelPresence show={showTidy}>{projectId && tidy && <PanelEnter><TidyNotesCard projectId={projectId} offer={tidy} onOffer={setTidy} /></PanelEnter>}</PanelPresence>
      {held && arrived && <PanelEnter key={`hint:${arrived.id}`}><TypingHint approval={arrived} provider={threadProvider(threadId)} /></PanelEnter>}
      {/* A password prompt always rises in, even right after a keyboard answer: a private prompt must be seen arriving. */}
      {request && <PanelEnter key={approval ? approval.id : questions[0] ? questions[0].id : delegated!.approval.id} always={!!approval && !!promptRequestInput(approval)}>
        {approval ? (
          inBlock ? <QuestionStub approval={approval} count={waiting} /> : <ApprovalRequestCard threadId={threadId} approval={approval} count={waiting} />
        ) : questions[0] ? (
          <AsyncQuestionPanel threadId={threadId} request={questions[0]} count={questions.length} />
        ) : (
          <DelegatedRequestCard request={delegated!} count={waiting} threadId={threadId} />
        )}
      </PanelEnter>}
    </StackedPanel></PanelPresence>
  )
}

/** While a card waits for the reader to pause: its question deadline does not run (it starts when the card is shown), and the
 *  hold is forgotten with the card. */
function useCardHoldEffects(approval: ApprovalRequest | null, held: boolean) {
  const id = approval?.id
  const timed = !!approval && !!questionDeadline(approval)
  useEffect(() => {
    if (!id || !held || !timed) return
    void actOnRequest(id, 'pause').catch(() => { /* an older daemon: the countdown keeps running */ })
    return () => { void actOnRequest(id, 'resume').catch(() => { /* resolved meanwhile */ }) }
  }, [id, held, timed])
  useEffect(() => () => { if (id) forgetCardHold(id) }, [id])
}

/** Sheets peeking out above the card while more requests wait: two at most, behind the one on top. */
function QueueSlivers({ count }: { count: number }) {
  const t = useTheme()
  const g = useGlass()
  const border = g.on ? g.frostRim : t.variant === 'dark' ? 'rgba(252, 252, 252, 0.052)' : 'rgba(13, 13, 13, 0.076)'
  const fill = frostFill(g, 'composer', t.popover, 'frostStacked')
  const sliver = (width: string, opacity: number) => (
    <div testId="request-sliver" style={{ alignSelf: 'center', width, height: 5, marginBottom: -1, flexShrink: 0, opacity, backgroundColor: fill, borderWidth: 1, borderBottomWidth: 0, borderColor: border, borderTopLeftRadius: 10, borderTopRightRadius: 10 }} />
  )
  return <>{count > 2 && sliver('84%', 0.45)}{sliver('88.7%', 0.7)}</>
}

/** `chat-composer-stacked-top`: the composer's glass at half strength, top corners
 *  rounded, inset by the composer radius, open at the bottom where the input
 *  continues it. Whole-window glass frosts it like the composer (class `composer`); else it is opaque. */
export function StackedPanel({ children, closed }: { children: ReactNode; closed: boolean }) {
  const t = useTheme()
  const g = useGlass()
  const border = g.on ? g.frostRim : t.variant === 'dark' ? 'rgba(252, 252, 252, 0.052)' : 'rgba(13, 13, 13, 0.076)'
  const fill = frostFill(g, 'composer', t.popover, 'frostStacked')
  return (
    <div
      testId="thread-request"
      backdrop={frostBackdrop(g, 'composer', RADIUS - 1)}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        // `.composer-panel-stack` (kit.css:2780) inside the `w-14/15` stacked frame:
        // min(14/15 of the column, column − 2 × radius), centred, open or closed.
        // Open, it overlaps the input by 1px (`-mb-px`) so the two read as one shell.
        width: '93.333%',
        alignSelf: 'center',
        marginBottom: closed ? 0 : -1,
        backgroundColor: fill,
        borderWidth: 1,
        borderBottomWidth: closed ? 1 : 0,
        borderColor: border,
        borderTopLeftRadius: RADIUS - 1,
        borderTopRightRadius: RADIUS - 1,
        borderBottomLeftRadius: closed ? RADIUS - 1 : 0,
        borderBottomRightRadius: closed ? RADIUS - 1 : 0,
      }}
    >
      <GlassEdge radius={RADIUS - 1} color={g.frostHighlight} />
      {/* Quiet text (counters, hints, placeholders, disabled buttons) stays readable on the frost at the glass floor. */}
      <ThemeScope theme={frostQuietTheme(t, g, fill)}>{children}</ThemeScope>
    </div>
  )
}

/** A question whose block is out of view: the question itself, and what a deadline will do. */
function QuestionStub({ approval, count }: { approval: ApprovalRequest; count: number }) {
  const t = useTheme()
  const provider = useApp((s) => s.open.thread?.provider.kind)
  const hint = questionDeadline(approval) ? <Countdown approval={approval} /> : <Label color={t.textTertiary} size={12} lineHeight={17} truncate>{splitQuestion(approval.summary).title}</Label>
  return <WaitingStub id={approval.id} icon={T.question} title={QUESTION_COPY.waiting(agentName(provider))} hint={hint} count={count} />
}

/** A delegated agent's request in the thread it works for: whose it is, then its own card. It leaves the composer to the
 *  person: a draft keeps its keys, and only an empty composer hands digits and arrows over, as for the thread's own card. */
function DelegatedRequestCard({ request, count, threadId }: { request: SurfacedRequest; count: number; threadId: ThreadId }) {
  const owner = request.owner as RequestOwner
  const { approval } = request
  const scope = useMemo(() => ({ owner, requestId: approval.id, shownIn: threadId }), [owner, approval.id, threadId])
  return <RequestOwnerScope.Provider value={scope}>
    <OwnerLine owner={owner} machineId={request.machineId} />
    {isVisualAnswerCard(approval) ? <ElsewhereStub approval={approval} owner={owner} machineId={request.machineId} count={count} /> : <ApprovalRequestCard threadId={approval.thread_id} approval={approval} count={count} />}
  </RequestOwnerScope.Provider>
}

/** A visual's question is answered under the visual, which is in the agent's thread. */
function ElsewhereStub({ approval, owner, machineId, count }: { approval: ApprovalRequest; owner: RequestOwner; machineId?: string; count: number }) {
  return <CardShell testId="delegated-visual-answer">
    <RequestHeader glyph={T.question} title={splitQuestion(approval.summary).title || 'Choose in the visual'} badge={count > 1 ? `1 of ${count}` : undefined} />
    <Hints left={null} right={<Button size="sm" variant="primary" testId="delegated-visual-open" onClick={() => openThread(owner.id, machineId ?? owner.machineId)}>Open thread</Button>} />
  </CardShell>
}

function ApprovalRequestCard({ threadId, approval, count }: { threadId: ThreadId; approval: ApprovalRequest; count: number }) {
  if (isVisualAnswerCard(approval)) return <VisualAnswerStub approval={approval} count={count} />
  const pick = pickRequestInput(approval)
  if (pick) return <PickRequestPanel approval={approval} input={pick} count={count} />
  const secret = secretRequestInput(approval)
  if (secret) return <SecretRequestPanel approval={approval} input={secret} count={count} />
  const schedule = scheduleProposalInput(approval)
  if (schedule) return <ScheduleProposalPanel approval={approval} input={schedule} count={count} />
  const mcp = mcpProposalInput(approval)
  if (mcp) return <McpProposalPanel approval={approval} input={mcp} count={count} />
  const provision = provisionCardInput(approval)
  if (provision) return <ProvisionRequestPanel approval={approval} input={provision} count={count} threadId={threadId} />
  const envFiles = sandboxEnvCardInput(approval)
  if (envFiles) return <SandboxEnvPanel approval={approval} input={envFiles} count={count} />
  const setup = sandboxSetupCardInput(approval)
  if (setup) return <SandboxSetupPanel approval={approval} input={setup} count={count} />
  if (briefProposalInput(approval) || settingsProposalInput(approval) || noteChangesProposalInput(approval) || leadGitCardInput(approval)) return <CoordinatorCard approval={approval} count={count} />
  const login = loginRequestInput(approval)
  if (login) return <LoginRequestPanel approval={approval} input={login} count={count} threadId={threadId} />
  const prompt = promptRequestInput(approval)
  if (prompt) return <PromptRequestPanel approval={approval} input={prompt} count={count} threadId={threadId} />
  const permission = permissionRequestInput(approval)
  if (permission) return <PermissionRequestPanel approval={approval} input={permission} count={count} threadId={threadId} />
  if (isRowCard(approval)) return <ApprovalCard threadId={threadId} approval={approval} count={count} />
  return <UserInputPanel approval={approval} count={count} />
}
