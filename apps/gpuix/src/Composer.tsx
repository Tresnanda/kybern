import { clipboardAttachments, type ClipboardImage } from './composer/clipboard.ts'
import { StatusGlyph } from './composer/StatusGlyph.tsx'
import { FooterRow, useFooterFit } from './composer/footerWidth.tsx'
import { TokenTextarea, type TokenTextareaHandle } from './composer/TokenTextarea.tsx'
import { CHIP_FONT_SIZE, type TokenReference } from './composer/token-text.ts'
import { type InputSelection } from './native/api.ts'
export { useComposerOverlayHeight, useMeasureComposerOverlay } from './composer/height.ts'
import { useMeasureComposerOverlay } from './composer/height.ts'
import { isShownImage } from '../../../packages/kybern-client/src/responseImages.ts'
import { coordinatorOpenParams, openingMessageText } from '../../../packages/kybern-client/src/coordinator.ts'
import { createdThreadId, optimisticThread, uuidv7, type NewChatCreate } from '../../../packages/kybern-client/src/newChat.ts'
import { newChats, optimisticCreates, useNewChat } from './composer/newChats.ts'
import { machineName } from './composer/outbox.ts'
import { countComposerSend } from './shell/starPromptApp.ts'
import { getNav } from './nav/store.ts'
import { removePending } from './composer/pending.ts'
import { goPage, openThread } from './nav/history.ts'
import { setNav } from './nav/store.ts'
import { N } from './nav/glyphs.ts'
import { activeEnvironment } from './shell/environment.ts'
import { Menu, MenuItem, MenuSeparator, MenuSub, Tip } from './nav/overlay.tsx'
import { load as loadEnvironmentPreference, save as saveEnvironmentPreference } from './shell/persist.ts'
// The composer (`views/Composer.tsx`, `composerPickerStyles.ts`): a 19.2px-radius
// card with the editor on top and a footer of 28px chips (+ menu, permission
// mode, model and effort), then the 32px round send button, which becomes the
// stop control while the thread runs. Queued follow-ups live in the composer tray above
// the card (`requests/ComposerTray.tsx`).
//
// `ThreadComposer` and `DraftComposer` wire it the way `views/Thread.tsx` and
// `views/Draft.tsx` do; the pickers and data live in `src/composer/`.
import { useGpuixRequired, type EventPayload, type PublicInstance } from '@gpuix/react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { keepsAccount } from '@/lib/accountUi'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { createComposerMentionReference, nextAttachmentLabel, type AttachmentReference } from '../../../packages/kybern-client/src/composerTokens.ts'
import { plainModelId, findModel, modelQualifier, selectedVariant, selectorEffort, triggerTraits, variantSelector } from '../../../packages/kybern-client/src/models.ts'
import { promptText } from '../../../packages/kybern-client/src/prompts.ts'
import {
  ApprovalRequest,
  FREE_CHAT_PROJECT_ID,
  type AccountSummary,
  type ProviderKind,
  isFreeChatProject,
  type ContentPart,
  type MachineId,
  type PermissionMode,
  type ProjectId,
  type ProviderInstance,
  type ProviderStatus,
  type SandboxSignInFrom,
  SANDBOX_SIGN_IN_CHOICE_FEATURE,
  type TaskItem,
  type Thread,
  type UserMessage,
} from '../../../packages/kybern-client/src/types.ts'
import { Icon } from './icons.tsx'
import { MatrixLoader } from './MatrixLoader.tsx'
import { Spinner } from './kit/Spinner.tsx'
import { upsert as upsertTask } from './tasks/store.ts'
import { asListed } from './machines/merged.ts'
import { localClient, requireThreadClient, ownProjectId, type StateThread, getState, refreshLists, setThreadOpen, usePaneCompact, focusPane, getFocusedPaneId, usePaneAccess, getPane, selectPaneThread, setPane, set, useApp, machineOfThreadId } from './state.ts'
import { newChatProject } from './nav/recentProjects.ts'
import { FONT_UI } from './theme.ts'
import { Para } from './transcript/kit.tsx'
import { ink, Label, REDUCED_MOTION, useTheme } from './ui.tsx'
import { GlassEdge } from './kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, raisedFill, useGlass } from './platform/glass.ts'
import { isPrimary, isPrimaryChord, shortcutLabel } from './platform/keys.ts'
import { addWindowKeyHandler } from './nav/keys.ts'
import { keyboardAnswer } from './requests/Panel.tsx'
import { isUserInput, connectorApproval } from '../../../packages/kybern-client/src/userInput.ts'
import { ANSWER_COPY } from '../../../packages/kybern-client/src/visualAnswer.ts'
import { isVisualAnswerCard, pendingVisualAnswer, replyToVisual } from './requests/VisualAnswer.tsx'
import { QUESTION_COPY } from '../../../packages/kybern-client/src/ui/question.ts'
import { answersInBlock, pendingBlockQuestion, replyToQuestion, useQuestionDrawing } from './requests/uiQuestion.ts'
import { registerThreadModelPicker, setThreadComposerFocus } from './composer/focus.ts'
import { markLaunchEnter } from './draft/store.ts'
import { handleCardKey, isRowCard } from './requests/actions.ts'
import { agentCardKey, cardKeyHandler, focusCard, hasAgentCard, leaveAgentCard, setComposerEmpty } from './requests/ui.ts'
import { noteKeystroke, openHeldCard } from './requests/typingGuard.ts'
import { createDraftStore } from './composer/drafts.ts'
import { kitOverlayOpen } from './kit/AlertDialog.tsx'
import { useControls } from './kit/controls.ts'
import { IconButton } from './kit/IconButton.tsx'
import { PickerChip } from './kit/PickerChip.tsx'
import { G } from './composer/glyphs.ts'
import { TOOLS } from './composer/tools.ts'
import { MenuText, MenuTrail } from './kit/menuRow.tsx'
import { muted, PickerItem, PickerMenu } from './composer/Menu.tsx'
import { clipboardSources, sendTargets } from '../../../packages/kybern-client/src/machineUtilities.ts'
import { glyphOfMachine, inNetwork, useMachines } from './machines/index.ts'
import { readClipboardFrom, sendClipboardTo } from './machines/clipboard.ts'
import { MachineBadge } from './sidebar/MachineBadge.tsx'
import { PlaceLine } from './machines/ThreadMachine.tsx'
import { stayForMessage } from './fork/waiting.ts'
import { carryReferences, useCompletion, type AttachmentView } from './composer/Completion.tsx'
import { findSecret, scanInsert, type SecretMatch } from './composer/secretCatcher.ts'
import { isSummonedCard } from './shell/waitingLine.ts'
import { SecretDetected, SecretNameForm, type SecretWorkspace, type StoredSecret } from './composer/SecretCatch.tsx'
import { secretMentionPart, toolMentionPart, type MentionPart } from '../../../packages/kybern-client/src/userInput.ts'
import { PanelEnter, PanelPresence } from './requests/Panel.tsx'
import { useThreadCommands } from './composer/commands.ts'
import { tokenIcon } from './composer/token-icons.ts'
import { accountLead, ModelPicker, ModelTriggerLabel } from './composer/ModelPicker.tsx'
import { PermissionPicker } from './composer/PermissionPicker.tsx'
import { onlyFullAccess } from '../../../packages/kybern-client/src/permissionModes.ts'
import { sessionPermissionModes } from '../../../packages/kybern-client/src/grokBuild.ts'
import { RunOnPicker } from './composer/RunOnPicker.tsx'
import { chooseMachine, useMachineLists, useMachineTarget, type MachineTarget } from './composer/machineTarget.ts'
import { draftProvider, draftSendAccount } from './composer/draftAccount.ts'
import { infoOf, primaryId } from './accounts/store.ts'
import { groupPathsKey } from './composer/groupPaths.ts'
import { Leave, Pop, SwapOnChange, useLeavingList } from './composer/motion.tsx'
import { Rise } from './motion/kit.tsx'
import { useNativeWindowSize } from './native/layout-hooks.ts'
import { Presence } from './motion/Presence.tsx'
import { DropHighlight } from './motion/DropHighlight.tsx'
import { ImageViewer, type MorphSource } from './motion/ImageMorph.tsx'
import { PATCHED_NATIVE } from './native/local-build.ts'
import { usePendingSends } from './composer/pending.ts'
import { observeElementBounds, type LayoutRect } from './native/layout.ts'
import type { PaintTransformProps } from '@gpuix/native/host'

import { hoverPressTransform } from './motion/press.ts'
import { describe, problemLine } from './problems/describe.ts'
import { toastProblem } from './problems/toast.ts'
import {
  launchNewChat,
  ensureLoaded,
  onComposerRestore,
  onComposerAttach,
  onComposerInsertChip,
  rememberSentDraft,
  getData,
  interruptThread,
  createOnMachine,
  loadCatalog,
  loadMachineLists,
  loadProviders,
  loadQueue,
  loadTarget,
  patch,
  patchDraft,
  removeQueued,
  sendToThread,
  setThreadMode,
  setThreadModel,
  sendUpload,
  uploadAgain,
  useComposer,
} from './composer/store.ts'
import { fileName } from './composer/uploadSource.ts'
import { wakePointer } from './native/fileDrag.ts'
import { createUploads, uploadFailure, useUploads, type Landed, type Upload, type UploadTarget } from './composer/uploads.ts'
import { useTakesDrops } from './composer/dropZone.ts'
import { MeterFill } from './motion/Meter.tsx'
import { toast } from './shell/toasts.tsx'
import { alreadyAttachedText, attachmentView, contentHash, newFiles } from './composer/attached.ts'
import { isGroupProject } from '../../../packages/kybern-client/src/groups.ts'
import { canSteer } from '../../../packages/kybern-client/src/steering.ts'
import { choiceFor, groupCreateParams, mappedGroupChoice } from './groups/tray.ts'
import { sandboxPlaceholder } from '../../../packages/kybern-client/src/sandboxes.ts'
import { keepNewSandbox, readyToSend, sandboxRequest, startingSandbox, useSandboxChoice } from './sandboxes/choice.ts'
import { agentBlocker, systemInfo } from './sandboxes/model.ts'
import { signInsWith } from '../../../packages/kybern-client/src/sandboxSystems.ts'
import { sandboxHomeOf, useSandboxSource } from './sandboxes/store.ts'
import { modelStays, SANDBOX_INSTANCE, sandboxAgent, sandboxAgentAfterComputerPick, sandboxModelChoice, sandboxProviders, sandboxSignInRows, sandboxSignInsMissing, signInsWithModels, threadSignInRows, type SandboxSignInRows } from '../../../packages/kybern-client/src/sandboxAgentChoice.ts'

export const COMPOSER_RADIUS = 19.2
const DEFAULT_PLACEHOLDER = 'Ask anything, @ to mention, $ skills, or / commands'

export function Composer({ thread, tray, placeholderEnter }: { thread: Thread | null; tray?: ReactNode; placeholderEnter?: PaintTransformProps }) {
  const status = useApp((s) => s.status)
  useEffect(() => {
    if (status === 'open') ensureLoaded()
  }, [status])
  // The open transcript folds `thread_updated` events, so its copy carries the
  // live status; the thread list only refreshes on `projects`/list changes.
  const live = useApp((s) => (!thread ? null : s.open.thread?.id === thread.id ? s.open.thread : s.threads.find((th) => th.id === thread.id) ?? thread))
  // The open copy comes from the owner's daemon, which does not name itself: without the owner, another machine's thread
  // would offer this machine's agents and accounts (and show its account as the CLI account).
  const owner = useApp(() => (live && !(live as StateThread).machineId ? machineOfThreadId(live.id) : undefined))
  const scoped = useMemo(() => (live && owner ? { ...live, machineId: owner } : live), [live, owner])
  return scoped ? <ThreadComposer key={scoped.id} thread={scoped} placeholderEnter={placeholderEnter} /> : <DraftComposer tray={tray} />
}

// ---- wiring: an open thread ----

function ThreadComposer({ thread, placeholderEnter }: { thread: StateThread; placeholderEnter?: PaintTransformProps }) {
  const pane = usePaneAccess()
  const threadId = thread.id
  // A send the daemon has not answered yet already counts as the running turn: the next Enter queues behind it.
  const starting = usePendingSends(threadId).some((p) => p.delivery === 'send' && p.state === 'sending')
  const running = thread.status === 'running' || thread.status === 'awaiting-approval' || starting
  const target = useComposer((d) => (d.target?.threadId === threadId ? d.target.state : null))
  // The agents and accounts of the machine that owns the thread (the machine you are at, unless the thread is another's).
  const { providers, accounts } = useMachineLists(thread.machineId)
  // A new chat still waiting in the outbox has no thread to send into yet.
  const waitingChat = useNewChat(threadId)?.state === 'waiting'
  const catalog = useComposer((d) => d.catalog)
  const catalogLoading = useComposer((d) => d.catalogLoading)
  const approval = useApp((s) => (s.open.thread?.id === threadId ? s.open.pendingApprovals[0] : null))
  const drawing = useQuestionDrawing(approval ?? null)
  const projectName = useApp(s => s.projects.find(p => p.id === thread.coordinator_project_id)?.name)

  useEffect(() => {
    if (!pane.frozen) void loadTarget(threadId, thread.machineId)
  }, [threadId, thread.machineId, thread.status, thread.provider.instance, thread.model, pane.frozen])

  const provider = target?.target.provider ?? thread.provider
  const catalogKey = `${threadId}:${provider.kind}:${provider.instance}`
  useEffect(() => {
    if (!pane.frozen) void loadCatalog(threadId, provider, ownProjectId(thread), false, thread.machineId).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogKey, thread.project_id, pane.frozen])
  const composerProviders = useMemo(
    () => providers.map((status) => (status.kind === provider.kind && catalog?.key === catalogKey ? catalog.status : status)),
    [providers, provider.kind, catalog, catalogKey],
  )
  // A thread in a sandbox offers the agents that run there, with their one sign-in each and none of the computer's accounts:
  // the sign-ins of the machine that keeps the thread, whose daemon runs the sandbox.
  const { signIns } = useSandboxSource(thread.sandbox ? sandboxHomeOf(thread) : undefined)
  const inBox = !!thread.sandbox && signIns.length > 0
  const boxSignIn = thread.sandbox?.sign_in
  const boxSignIns = useMemo(() => threadSignInRows(thread), [boxSignIn, thread.sandbox?.service, thread.provider.kind]) // eslint-disable-line react-hooks/exhaustive-deps
  const boxProviders = useMemo(() => (inBox ? sandboxProviders(signInsWithModels(signIns, boxSignIns), composerProviders) : null), [inBox, signIns, boxSignIns, composerProviders])
  const targetChanged = !!target && (target.target.provider.kind !== thread.provider.kind || target.target.provider.instance !== thread.provider.instance)
  const mode = targetChanged ? target?.pending_permission_mode ?? thread.permission_mode : thread.permission_mode
  const coordinator = !!thread.coordinator_project_id
  const handoffSelected =
    !!target && (targetChanged || (target.target.model ?? null) !== (thread.model ?? null) || (target.target.effort ?? null) !== (thread.effort ?? null))
  const chooseTarget = async (next: ProviderInstance, model?: string, effort?: string, inherit = !target?.account_override) => {
    const state = await requireThreadClient(threadId, thread.machineId).call('threads.target.set', { thread_id: threadId, target: { provider: next, model, effort }, inherit_account: inherit })
    patch({ target: { threadId, state } })
  }

  const switchHarness = async (next: ProviderInstance, model?: string, effort?: string) => {
    if (running) throw new Error("Finish or stop the Coordinator's current turn before changing its harness.")
    const available = providers.find(p => p.kind === next.kind && p.available)
    if (!available) throw new Error('Choose an available harness for the Coordinator.')
    const modes = available.supported_permission_modes
    const permission = modes.includes(thread.permission_mode) ? thread.permission_mode : modes.includes('supervised') ? 'supervised' : modes[0]
    if (!permission) throw new Error('This harness does not expose a supported permission mode.')
    const owner = activeEnvironment()
    const switched = await requireThreadClient(threadId, thread.machineId).call('coordinator.switch_harness', { project_id: thread.coordinator_project_id!, provider: next, model, effort, permission_mode: permission })
    if (owner !== activeEnvironment()) return
    const state = pane.get()
    set({ threads: state.threads.map(t => t.id === switched.id && t.machineId === thread.machineId ? asListed(t, switched) : t) })
    if (state.open.thread?.id === switched.id) setThreadOpen(switched.id, { ...state.open, thread: switched })
    await loadTarget(switched.id)
  }

  return (
    <ComposerView
      draftKey={`thread:${threadId}`}
      focusRef={(focus) => setThreadComposerFocus(pane.id, focus)}
      projectId={isFreeChatProject(thread.project_id) ? undefined : thread.project_id}
      currentThreadId={threadId}
      thread={thread}
      placeholder={
        approval
          ? isVisualAnswerCard(approval) ? ANSWER_COPY.placeholder
          : answersInBlock(drawing) ? QUESTION_COPY.placeholder
          : isUserInput(approval) && !connectorApproval(approval) ? 'Answer the questions above'
          : isSummonedCard(approval) ? 'Choose above to continue' : 'Resolve this approval request to continue'
          : running
            ? 'Ask for follow-up changes'
            : coordinator
              ? `What should we work on in ${projectName ?? 'this project'}?`
              : thread.sandbox ? sandboxPlaceholder(thread.sandbox) : undefined
      }
      running={running}
      starting={starting && thread.status !== 'running' && thread.status !== 'awaiting-approval'}
      onStop={() => void interruptThread(threadId).catch(() => {})}
      onSend={(message, delivery) => {
        // A message typed while a visual or a question's block waits for an answer answers it in words.
        const waiting = pendingVisualAnswer(threadId), asked = pendingBlockQuestion(threadId)
        return (waiting && replyToVisual(waiting, message)) || (asked && replyToQuestion(asked, message)) || stayForMessage(threadId, thread.machineId)?.then(() => sendToThread(threadId, message, delivery)) || sendToThread(threadId, message, delivery)
      }}
      sendDisabled={waitingChat}
      sendDisabledReason={waitingChat ? `Waiting for ${machineName(thread.machineId)}. You can send again once it has the chat.` : undefined}
      canSteer={handoffSelected || canSteer(thread.provider)}
      mode={mode}
      onModeChange={(m) => void setThreadMode(threadId, m, thread.machineId).catch((e) => toastProblem(e, { action: 'change the permission mode', retry: () => void setThreadMode(threadId, m, thread.machineId).catch(() => {}) }))}
      provider={provider}
      providers={boxProviders ?? composerProviders}
      accounts={boxProviders ? NO_ACCOUNTS : accounts}
      {...(boxProviders ? { inSandbox: true, sandboxSignIns: boxSignIns } : {
        accountFollowsDefaults: target ? !target.account_override : undefined,
        accountKept: keepsAccount(thread, provider, accounts, infoOf(thread.machineId ?? primaryId())?.version),
        onAccountChange: coordinator ? running ? undefined : (instance: string | null) => switchHarness({ ...provider, instance: instance ?? 'default' }, thread.model ?? undefined, thread.effort ?? undefined) : (instance: string | null) => chooseTarget({ ...provider, instance: instance ?? 'default' }, target?.target.model ?? undefined, target?.target.effort ?? undefined, instance === null),
      })}

      model={target?.target.model ?? thread.model ?? undefined}
      effort={target?.target.effort ?? thread.effort ?? undefined}
      onModelChange={coordinator ? running ? undefined : (model, effort) => switchHarness(provider, model, effort) : (model, effort) => setThreadModel(threadId, model, effort, thread.machineId)}
      // A sandbox keeps the agent it started with (`set_sandbox_target`): the others are there, dimmed, for a new thread.
      onProviderChange={thread.sandbox ? undefined : coordinator ? running ? undefined : (next, choice) => switchHarness(next, choice?.model, choice?.effort) : (next, choice) => chooseTarget(next, choice?.model, choice?.effort, !choice?.pinAccount)}
      catalogLoading={catalogLoading === catalogKey}
      onReloadModels={(force) => loadCatalog(threadId, provider, ownProjectId(thread), force, thread.machineId).then(() => {})}
      placeholderEnter={placeholderEnter}
      machinePicker={<PlaceLine thread={thread} />}
    />
  )
}

// ---- wiring: the home screen ----

/** The draft's agent, as `views/Draft.tsx:55-66` picks it. */
export function useDraftTarget(stayLocal = false) {
  const draft = useComposer((d) => d.draft)
  const projects = useApp((s) => s.projects)
  const entry = useApp(s => s.draft)
  // Until a draft names its project (the first frames of a launch) it is the one a new chat starts in.
  const unnamed = !entry.projectId && draft.projectId === undefined
  const fallback = useApp(() => (unnamed ? newChatProject() : undefined))
  const projectId = entry.projectId || (unnamed ? fallback ?? null : draft.projectId ?? null)
  const listed = projectId ? projects.find((p) => p.id === projectId) : undefined
  // Where the chat runs (`composer/machineTarget.ts`): with one machine this is the machine you are at, at no cost. A project that
  // only another machine has runs there. A Coordinator or a task's run stays on the machine you are at.
  const chosenTarget = useMachineTarget(projectId ?? null, !stayLocal)
  // A sandbox instead of a computer. The computer the person is at starts it if it has the project, whichever is chosen, else
  // the one that has it; one that is there already is joined through the machine that keeps it.
  const local = chosenTarget.choices.find((choice) => choice.isLocal)
  const keeper = chosenTarget.remote && !local?.selectable ? chosenTarget.chosen : local
  const sandboxHome = sandboxHomeOf(keeper)
  const sandbox = useSandboxChoice(projectId, listed, !stayLocal && (keeper ? keeper.selectable && (keeper.isLocal || keeper.state === 'online') : !chosenTarget.remote), sandboxHome, chosenTarget.choices)
  const sandboxOn = sandbox.wanted ? sandbox.target?.home ?? keeper?.machineId : undefined
  const machine = useMemo<MachineTarget>(() => {
    const runs = sandboxOn ? chosenTarget.choices.find((choice) => choice.machineId === sandboxOn) : undefined
    if (!runs || runs === chosenTarget.chosen) return chosenTarget
    const { machineId: _chosen, groupPathsReady: _ready, groupPathsError: _error, ...rest } = chosenTarget
    return { ...rest, chosen: runs, ...(runs.isLocal ? {} : { machineId: runs.machineId }), remote: !runs.isLocal, reachable: runs.state === 'online' }
  }, [sandboxOn, chosenTarget])
  const { providers, settings, accounts, loading: listsLoading, loaded: listsLoaded } = useMachineLists(machine.machineId)
  // The checkout the lists follow: the chosen machine's own (its path keys that machine's project accounts).
  const project = machine.remote && machine.chosen?.project ? machine.chosen.project : listed
  const machineProviders = providers
  const available = useMemo(() => machineProviders.filter((p) => p.available), [machineProviders])
  // Never an account this machine doesn't list: after a machine switch the picker shows what the send uses (#431).
  const computerProvider = useMemo(
    () => draftProvider({ stored: draft.provider, available, accounts, settings, ...(project ? { projectPath: project.path } : {}) }),
    [draft.provider, available, settings, project, accounts],
  )
  // In a sandbox only the agents it runs are offered, each with its one sign-in: no accounts, nothing about the computer's
  // installs. The computer's own agent, account and models stay in the draft for when a computer is chosen again.
  const { services, signIns: allSignIns, loaded: sandboxLoaded, error: sandboxError } = useSandboxSource(sandboxHome)
  const service = sandbox.target?.service
  // Some systems don't get the service's own sign-ins, so an agent needs Kybern's there.
  const system = systemInfo(sandbox.offers.find((item) => item.service === service), sandbox.target?.system)
  const signIns = useMemo(() => signInsWith(system, service, allSignIns), [system, service, allSignIns])
  const inSandbox = sandbox.wanted && signIns.length > 0
  // An agent signed in both at the service and in Kybern can use either in a new sandbox; one that exists has its own.
  const atService = inSandbox && !sandbox.target?.boxId && infoOf(sandboxHome ?? primaryId())?.features?.includes(SANDBOX_SIGN_IN_CHOICE_FEATURE) ? services.find((item) => item.id === service) : undefined
  const sandboxSettings = settings?.sandboxes, chosenSignIns = service ? draft.sandboxSignIns?.[service] : undefined
  const signInRows = useMemo<SandboxSignInRows>(
    () => (atService ? sandboxSignInRows({ signIns, service: atService, settings: sandboxSettings, projectId, chosen: chosenSignIns }) : {}),
    [atService, signIns, sandboxSettings, projectId, chosenSignIns],
  )
  const boxProviders = useMemo(() => (inSandbox ? sandboxProviders(signInsWithModels(signIns, signInRows), machineProviders) : null), [inSandbox, signIns, signInRows, machineProviders])
  const boxKind = inSandbox ? sandboxAgent({ chosen: draft.sandboxAgent, computer: computerProvider?.kind, signIns, service }) : null
  const provider = useMemo<ProviderInstance | null>(() => (!inSandbox ? computerProvider : boxKind ? { kind: boxKind, instance: SANDBOX_INSTANCE } : null), [inSandbox, computerProvider, boxKind])
  // Only what the person chose is sent; otherwise the daemon follows its settings.
  const signInFrom = boxKind && signInRows[boxKind] ? chosenSignIns?.[boxKind] : undefined
  const signInsMissing = useMemo(() => (inSandbox ? sandboxSignInsMissing(signIns, service) : undefined), [inSandbox, signIns, service])
  const pinAccount = !inSandbox && !!provider && draftSendAccount(draft.provider, provider).pin
  const sendAccount = !provider ? null : inSandbox ? provider : draftSendAccount(draft.provider, provider).provider
  const preferred = draft.mode ?? settings?.default_permission_mode ?? 'supervised'
  const status = provider ? (boxProviders ?? available).find((p) => p.kind === provider.kind) : undefined
  const mode: PermissionMode = onlyFullAccess(status ?? provider?.kind) ? 'full-access' : status && !status.supported_permission_modes.includes(preferred) ? status.supported_permission_modes[0] ?? preferred : preferred
  const useWorktree = !projectId ? false : draft.worktree ?? project?.worktrees_default ?? settings?.worktrees_default ?? false
  const choice = !provider ? undefined : inSandbox ? sandboxModelChoice({ sandbox: draft.sandboxModels?.[provider.kind], computer: draft.models[provider.kind], catalog: status?.models ?? [] }) : draft.models[provider.kind]
  return {
    draft, projectId, project, listed, machine, sandbox, providers: boxProviders ?? machineProviders, accounts: inSandbox ? NO_ACCOUNTS : accounts, listsLoading, listsLoaded,
    provider, pinAccount, sendAccount, mode, status, useWorktree, choice, inSandbox, signIns, signInsMissing, signInRows, signInFrom, sandboxLoading: !sandboxLoaded && !sandboxError,
  }
}

const NO_ACCOUNTS: AccountSummary[] = []

/** What the new chat screen (`Draft.tsx`) adds to the draft composer: an attached Up next task, the pick-up's keyboard entry
 *  and the launch record for the send transition. */
export interface DraftExtras {
  /** Sends through `tasks.items.send` (Send to agent) instead of `threads.create`; Send works with nothing typed. */
  task?: TaskItem | null
  placeholder?: string
  onEmptyDown?: () => boolean
  focusRef?: (focus: () => void) => void
  /** The send has a thread id: record where the prompt was, before the page switches. */
  onLaunch?: (threadId: string, snapshot: ComposerSnapshot | undefined) => void
  /** The send started the task's run. */
  onTaskSent?: () => void
}

export function DraftComposer({ tray, extras = {} }: { tray?: ReactNode; extras?: DraftExtras }) {
  const pane = usePaneAccess()
  // The new chat mounts this directly (not through `Composer`), so it loads the agents itself.
  const status = useApp((s) => s.status)
  useEffect(() => {
    if (status === 'open') ensureLoaded()
  }, [status])
  const coordinator = useApp(s => s.draft.purpose === 'coordinator')
  const { projectId, project, listed, machine, sandbox, providers, accounts, listsLoading: loading, provider, pinAccount, sendAccount, mode, useWorktree, choice, draft, inSandbox, signIns: sandboxSignIns, signInsMissing, signInRows, signInFrom, sandboxLoading } = useDraftTarget(coordinator || !!extras.task)
  const sandboxBlocked = !sandbox.wanted ? undefined : sandboxLoading ? 'Reading your sandboxes…' : provider && agentBlocker(provider.kind, sandboxSignIns) === 'unsupported' ? `${PROVIDER_LABEL[provider.kind] ?? 'This agent'} can’t run in a sandbox yet. Choose another agent.` : undefined
  // An unedited group spans every target member without needing to translate any source paths, even offline.
  const groupNeedsMapping = machine.groupPathsReady === false && draft.group?.projectId === projectId &&
    (draft.group.members !== null || Object.keys(draft.group.baseBranches).length > 0)
  // The chip's machine, local or not: a merged project row otherwise resolves to the row's owner, whatever the chip says.
  const chosenMachine = machine.chosen?.machineId, chosenProject = machine.chosen?.projectId
  const listsOn = useMemo(() => (chosenMachine ? { id: chosenMachine, ...(chosenProject ? { projectId: chosenProject } : {}) } : undefined), [chosenMachine, chosenProject])

  return (
    <ComposerView
      key={`${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`}
      draftKey={`${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`}
      placeholder={extras.placeholder ?? (coordinator ? 'Describe the outcome, constraints, and what success looks like' : undefined)}
      projectId={projectId ?? undefined}
      above={tray}
      launch
      allowEmptySend={!!extras.task}
      onEmptyDown={extras.onEmptyDown}
      focusRef={extras.focusRef}
      mode={mode}
      onModeChange={(m) => patchDraft({ mode: m }, pane.id)}
      provider={provider}
      providers={providers}
      accounts={accounts}
      model={choice?.model}
      effort={choice?.effort}
      inSandbox={inSandbox}
      startsInSandbox={sandbox.wanted}
      sandboxSignInsMissing={signInsMissing}
      sandboxSignIns={signInRows}
      onModelChange={async (model, effort) => {
        if (!provider) return
        const draft = getData(pane.id).draft
        // A sandbox keeps its own choice; the computer's comes back when a computer is chosen again.
        if (inSandbox) patchDraft({ sandboxModels: { ...draft.sandboxModels, [provider.kind]: { model, effort } } }, pane.id)
        else patchDraft({ models: { ...draft.models, [provider.kind]: { model, effort } } }, pane.id)
      }}
      onProviderChange={async (next, nextChoice) => {
        const draft = getData(pane.id).draft
        const nextStatus = providers.find((item) => item.kind === next.kind)
        // A Full-access-only harness (Antigravity) gets Full access from the derived mode; the draft keeps its own choice for switching back.
        const keepMode = !nextStatus || onlyFullAccess(nextStatus) || nextStatus.supported_permission_modes.includes(mode)
        const modeChange = keepMode ? {} : { mode: nextStatus!.supported_permission_modes.includes('supervised') ? 'supervised' as const : nextStatus!.supported_permission_modes[0] ?? mode }
        if (inSandbox) {
          const service = sandbox.target?.service
          if (nextChoice?.signIn && service) {
            const from = nextChoice.signIn
            const { [next.kind]: held, ...otherModels } = draft.sandboxModels ?? {}
            const stays = modelStays(sandboxSignIns.find((entry) => entry.agent === next.kind), signInRows[next.kind]?.find((row) => row.from === from), held?.model)
            patchDraft({
              sandboxAgent: next.kind,
              sandboxSignIns: { ...draft.sandboxSignIns, [service]: { ...draft.sandboxSignIns?.[service], [next.kind]: from } },
              ...(stays ? {} : { sandboxModels: otherModels }),
              ...modeChange,
            }, pane.id)
            return
          }
          const { model, effort } = nextChoice ?? {}
          patchDraft({ sandboxAgent: next.kind, ...(nextChoice ? { sandboxModels: { ...draft.sandboxModels, [next.kind]: { model, effort } } } : {}), ...modeChange }, pane.id)
          return
        }
        // The agent on screen stays when a sandbox is chosen next, while it can run there.
        const carried = sandboxAgentAfterComputerPick(next.kind, sandboxSignIns)
        patchDraft({
          provider: { ...next, pinAccount: nextChoice?.pinAccount ?? next.instance !== 'default' },
          models: nextChoice ? { ...draft.models, [next.kind]: nextChoice } : draft.models,
          ...(carried ? { sandboxAgent: carried } : {}),
          ...modeChange,
        }, pane.id)
      }}
      catalogLoading={loading}
      onReloadModels={(force) => machine.machineId ? loadMachineLists(machine.machineId, force, machine.chosen?.projectId) : loadProviders(force, projectId ?? undefined).then(() => {})}
      machinePicker={machine.show || sandbox.offered ? <RunOnPicker target={machine} sandbox={sandbox} projectId={projectId} project={listed} /> : undefined}
      beforeSend={() => readyToSend(sandbox, provider?.kind, sandboxSignIns)}
      uploadMachine={machine.remote ? machine.machineId : undefined}
      uploadWaits={machine.remote && !machine.reachable}
      agentsOn={machine.remote ? machine.chosen?.name : undefined}
      listsOn={listsOn}
      sendDisabled={!provider || groupNeedsMapping || (coordinator && !projectId) || !!sandboxBlocked}
      sendDisabledReason={sandboxBlocked ? sandboxBlocked : groupNeedsMapping ? machine.groupPathsError ?? 'Matching repositories on the selected machine…' : !provider ? machine.remote && !machine.reachable ? `${machine.chosen?.name} is offline and its agents have not been seen yet.` : 'Choose an available agent before sending.' : coordinator && !projectId ? 'Choose a project for the Coordinator.' : undefined}
      onSend={async (message, _delivery, snapshot) => {
        if (!provider || !sendAccount) return
        // A new chat is made on the machine the user is at, or on the one the machine chip names (`composer/machineTarget.ts`).
        const target = machine.remote && !coordinator && !extras.task ? machine.chosen : undefined
        const client = localClient()
        if (!client) throw new Error('Reconnect and try again.')
        // Joining a sandbox says nothing about where the next chat without one runs.
        if (machine.show && machine.chosen && !(sandbox.wanted && sandbox.target?.home)) chooseMachine(machine.key, machine.chosen.machineId, pane.id)
        // Enter starts the chat on this frame (`composer/newChats.ts`): the thread id is ours, the page switches and the
        // prompt flies into its bubble while the daemon makes the thread behind it.
        const threadId = uuidv7()
        const owner = activeEnvironment()
        const live = () => localClient() === client && owner === activeEnvironment()
        // A daemon before 0.15.0 ignores the client's ids and names the thread itself: it gets the awaited create.
        // Another machine honours the ids too (every machine in a network is new enough to be in it).
        const optimistic = target ? true : optimisticCreates(getNav().version)
        const ids = (messageId: string) => (optimistic ? { thread_id: threadId, message_id: messageId } : {})
        const launch = async (thread: Thread, worktree: boolean, create: NewChatCreate, sent: UserMessage = message) => {
          const draftKey = `${pane.id}:${coordinator ? 'coordinator' : 'project'}:${projectId ?? 'free'}`
          if (!optimistic) {
            const id = createdThreadId(await create(sent, crypto.randomUUID()))
            drafts.drop(draftKey)
            if (!id || !live()) return
            extras.onLaunch?.(id, snapshot)
            await refreshLists()
            if (live()) void selectPaneThread(pane.id, id)
            return
          }
          // The prompt now belongs to the thread: drop the saved draft before the page switches, so no composer reloads it.
          drafts.drop(draftKey)
          extras.onLaunch?.(threadId, snapshot)
          launchNewChat({ paneId: pane.id, threadId, thread, message: sent, worktree, create, ...(target ? { machine: { id: target.machineId, name: target.name } } : {}) })
        }
        const account = sendAccount
        const base = { id: threadId, provider: account, model: choice?.model, effort: choice?.effort, permissionMode: mode, message }
        const task = extras.task
        if (task && !coordinator) {
          // `RunComposer`'s single-task send: the thread is recorded as the task's next run and the task becomes running.
          if (!projectId) throw new Error('Choose a project to run this task in.')
          // The task leads the message as its chip, as the daemon would add it, so the first bubble shows it at once.
          const pending = task.pending_followup?.trim()
          const chip = { type: 'mention' as const, name: task.key, path: `kybern://task/${task.id}`, display_name: `${task.key} ${task.title}` }
          const sent = { ...message, parts: [chip, ...(pending ? [{ type: 'text' as const, text: pending }] : []), ...message.parts] }
          await launch(optimisticThread({ ...base, projectId, title: task.title }), useWorktree, async (first, messageId) => {
            const result = await client.call('tasks.items.send', {
              id: task.id,
              provider: account,
              model: choice?.model,
              effort: choice?.effort,
              permission_mode: mode,
              use_worktree: useWorktree,
              base_branch: useWorktree ? draft.baseBranch ?? null : null,
              project_id: projectId,
              message: first,
              note_ids: [...new Set([...task.note_ids, ...(task.source_note_id ? [task.source_note_id] : [])])],
              ...ids(messageId),
            })
            if (live()) {
              upsertTask(result.task)
              extras.onTaskSent?.()
            }
            return result.thread_id
          }, sent)
          return
        }
        if (coordinator) {
          const available = providers.find(p => p.kind === provider.kind && p.available)
          if (!projectId || !available) throw new Error('Choose a project and an available harness.')
          // A Coordinator plans the attached task rather than running it: the task goes in as a mention, which the daemon
          // expands for the provider.
          const lead = task ? [{ type: 'mention' as const, name: task.key, path: `kybern://task/${task.id}`, display_name: `${task.key} ${task.title}` }] : []
          const sent = lead.length ? { ...message, parts: [...lead, ...message.parts] } : message
          // The project has its Coordinator already: the message is an ordinary send to it.
          const existing = getState().threads.find(t => t.coordinator_project_id === projectId)
          if (existing) {
            drafts.drop(`${pane.id}:coordinator:${projectId}`)
            void selectPaneThread(pane.id, existing.id)
            await sendToThread(existing.id, sent, 'send')
            if (task) extras.onTaskSent?.()
            return
          }
          // `coordinator.open` takes the opening words as text: an image alone would never reach it.
          if (!openingMessageText(sent)) throw new Error('Tell the Coordinator about the project first.')
          const params = coordinatorOpenParams({ projectId, provider: available, instance: provider.instance, model: choice?.model, effort: choice?.effort, permissionMode: mode, openingMessage: openingMessageText(sent) })
          const projectName = getState().projects.find(p => p.id === projectId)?.name ?? 'Project'
          await launch(optimisticThread({ ...base, provider: params.provider, projectId, message: sent, title: `${projectName} coordinator`, coordinatorProjectId: projectId }), false, async (first, messageId) => {
            const result = await client.call('coordinator.open', { ...params, opening_message: openingMessageText(first), ...ids(messageId) })
            if (!optimistic || result.thread.id === threadId) { if (task && live()) extras.onTaskSent?.(); return result.thread.id }
            // Another client opened this project's Coordinator first: the message goes to that one, and the page follows it.
            await client.call('threads.send', { thread_id: result.thread.id, message: first, message_id: messageId })
            newChats.forget(threadId)
            removePending(threadId, messageId)
            if (task && live()) extras.onTaskSent?.()
            if (live() && getPane(pane.id)?.selectedId === threadId) void selectPaneThread(pane.id, result.thread.id)
          }, sent)
          return
        }
        const freeChat = !projectId
        const box = sandbox.wanted ? sandbox.target : null
        // Never on a computer instead of a sandbox (`beforeSend` already stopped it).
        if (sandbox.wanted && (!projectId || !box)) throw new Error('Set up a sandbox, or choose this computer.')
        if (projectId && box) keepNewSandbox(projectId, box, pane.id)
        // The thread opens at once and says how far its sandbox is; the message waits at the daemon until the sandbox takes it.
        const starting = box ? { sandbox: startingSandbox(box, sandbox.existing, signInFrom) } : {}
        const worktree = useWorktree && !freeChat && !box
        if (target) {
          // The chat is made on another machine; if that machine is away the create waits in the outbox ("Waiting for satyamas").
          const thread: StateThread = {
            ...optimisticThread({ ...base, projectId: projectId ?? FREE_CHAT_PROJECT_ID }),
            machineId: target.machineId,
            ...(target.projectId ? { ownProjectId: target.projectId } : {}),
            ...(target.state === 'online' ? {} : { offline: true }),
            ...starting,
          }
          await launch(thread, worktree, (first, messageId) => createOnMachine(target, {
            ...(target.projectId ? { project_id: target.projectId } : {}),
            provider: account,
            pin_account: pinAccount,
            permission_mode: mode,
            model: choice?.model,
            effort: choice?.effort,
            use_worktree: worktree,
            ...(draft.baseBranch ? { base_branch: draft.baseBranch } : {}),
            ...(box ? { sandbox: sandboxRequest(box, signInFrom) } : {}),
            ...(project && isGroupProject(project) ? groupCreateParams(project, mappedGroupChoice(draft.group, projectId!, draft.groupPaths?.[groupPathsKey(machine.key, projectId!, target.machineId)]), worktree) : {}),
            message: first,
            thread_id: threadId,
            message_id: messageId,
          }))
          return
        }
        if (projectId && box) {
          await launch({ ...optimisticThread({ ...base, projectId }), ...starting }, false, (first, messageId) => client.call('threads.create', {
            project_id: projectId,
            provider: account,
            pin_account: pinAccount,
            permission_mode: mode,
            model: choice?.model,
            effort: choice?.effort,
            use_worktree: false,
            base_branch: draft.baseBranch ?? undefined,
            // A sandbox gets every repository of a group.
            ...(project && isGroupProject(project) ? groupCreateParams(project, choiceFor(draft.group, project.id), false) : {}),
            sandbox: sandboxRequest(box, signInFrom),
            message: first,
            ...ids(messageId),
          }))
          return
        }
        await launch(optimisticThread({ ...base, projectId: projectId ?? FREE_CHAT_PROJECT_ID }), useWorktree && !freeChat, async (first, messageId) => {
          return await client.call('threads.create', {
            ...(projectId ? { project_id: projectId } : {}),
            provider: account,
            pin_account: pinAccount,
            permission_mode: mode,
            model: choice?.model,
            effort: choice?.effort,
            use_worktree: useWorktree,
            base_branch: draft.baseBranch ?? undefined,
            // A group project: the repositories this chat gets and their branches (`groups/tray.ts`), next to the client ids.
            ...(project && isGroupProject(project) ? groupCreateParams(project, choiceFor(draft.group, project.id), useWorktree) : {}),
            message: first,
            ...ids(messageId),
          })
        })
      }}
    />
  )
}

// ---- the shell ----

interface Attachment {
  id: string
  name: string
  media_type: string
  size: number
  /** Inline label (`image1`) the prompt can mention as `@image1`. */
  label: string
  path: string
  /** A pasted image's content digest, so pasting the same picture twice attaches it once (`composer/attached.ts`). */
  hash?: string
  /** The machine its upload is on (`ComposerViewProps.uploadMachine`; unset or '' for the default). */
  machine?: string
  /** The asset on `machine` once a machine switch uploaded it again; `id` stays the tile's identity. */
  asset?: string
  /** The upload's tile, which this one continues in place. */
  tile?: string
}

/**
 * A model id the catalog has not listed yet (it loads a few seconds after
 * launch): `claude-fable-5-1` reads "Claude Fable 5.1", as the desktop's
 * fallback comment in `views/Composer.tsx` intends; other ids show as they are.
 */
function uncataloguedName(id: string): string {
  const model = plainModelId(id)
  const claude = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/)
  if (!claude) return model
  return `Claude ${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
}

const threadDraftKey = (paneId: string, threadId: string) => `${paneId}:thread:${threadId}`
/** What was typed goes with a thread that moved to another machine; its files upload again there (`uploadAgain`). */
export function carryDraft(paneId: string, from: string, to: string) {
  const [old, next] = [threadDraftKey(paneId, from), threadDraftKey(paneId, to)]
  // What is still on its way goes to the other machine from the start.
  const owner = machineOfThreadId(to)
  uploads.move(old, next, { threadId: to, ...(owner ? { machine: machineName(owner) } : {}) })
  const draft = drafts.get(old)
  if (!draft || drafts.get(next)) return
  carryReferences(old, next)
  drafts.keep(next, draft.text, draft.attachments.map((a) => ({ ...a, machine: from })))
  drafts.drop(old, true)
}

/** Text and attachments kept per thread or project while the composer is away (`composer/drafts.ts`). */
const drafts = createDraftStore<Attachment>(() => loadEnvironmentPreference<[string, { text: string; attachments: Attachment[] }][]>('kybern.composer.drafts', []), (entries) => saveEnvironmentPreference('kybern.composer.drafts', entries))

const landed = (list: Attachment[], file: Landed): Attachment[] =>
  list.some((a) => (file.hash && a.hash === file.hash)) || !newFiles(list, [file.path]).fresh.length ? list : [...list, { ...file, label: nextAttachmentLabel(file.media_type, list.map((a) => a.label)) }]

/** The composers on screen, by draft: a file that arrives while its composer is away goes into the kept draft instead. */
const landings = new Map<string, { land: (file: Landed) => void; refuse: (message: string) => void }>()
const uploads = createUploads({
  send: sendUpload,
  land: (key, file) => {
    const composer = landings.get(key)
    if (composer) return composer.land(file)
    const draft = drafts.get(key)
    drafts.keep(key, draft?.text ?? '', landed(draft?.attachments ?? [], file))
  },
  refuse: (key, message) => { const composer = landings.get(key); if (composer) composer.refuse(message); else toast.warning(message) },
})

/** Pasted keys the person chose to keep as text (this session, in memory only): they are not flagged again. */
const keptSecrets = new Set<string>()

export interface ComposerViewProps {
  draftKey: string
  /** Enables @ files and the skill catalog (`views/Composer.tsx` `projectId`). */
  projectId?: ProjectId
  currentThreadId?: string
  /** The open thread: its slash commands (`composer/commands.ts`) replace the home screen's. */
  thread?: Thread
  placeholder?: string
  running?: boolean
  /** `running` only because a send has not been answered yet: Enter still queues behind it, but the button shows that send
   *  in flight, not Stop (there is no turn to stop yet). */
  starting?: boolean
  onStop?: () => void
  onSend: (message: UserMessage, delivery: 'send' | 'queue' | 'steer', snapshot?: ComposerSnapshot) => Promise<void>
  canSteer?: boolean
  sendDisabled?: boolean
  /** Runs before a send takes the text; `false` keeps the message in the composer (something it needs opened instead). */
  beforeSend?: () => boolean
  sendDisabledReason?: string
  readOnly?: boolean
  lockMode?: boolean
  mode: PermissionMode
  onModeChange: (mode: PermissionMode) => void
  provider: ProviderInstance | null
  providers: ProviderStatus[]
  accounts: import('../../../packages/kybern-client/src/types.ts').AccountSummary[]
  accountFollowsDefaults?: boolean
  accountKept?: boolean
  onAccountChange?: (instance: string | null) => Promise<void>
  model?: string | null
  effort?: string | null
  onModelChange?: (model: string | undefined, effort: string | undefined) => Promise<void>
  onProviderChange?: (provider: ProviderInstance, choice?: { model?: string; effort?: string; pinAccount?: boolean; signIn?: SandboxSignInFrom }) => Promise<void>
  catalogLoading: boolean
  onReloadModels: (force: boolean) => Promise<void>
  above?: ReactNode
  /** The draft (text and attachments) became empty or non-empty; the task dock collapses an empty one when the page is clicked. */
  onEmptyChange?: (empty: boolean) => void
  /** The new chat: the prompt and its attachments stay in place (read-only) until the send resolves, so the thread page can
   *  carry them away (`draft/Morph.tsx`), and `onSend` receives where they were on screen. */
  launch?: boolean
  /** Send is enabled with nothing typed (a task is attached: the run starts from the task). */
  allowEmptySend?: boolean
  /** ↓ in an empty editor with no completion open; true when it moved focus elsewhere (the new chat's pick-up). */
  onEmptyDown?: () => boolean
  /** Receives a function that focuses the editor (focus comes back from the pick-up). */
  focusRef?: (focus: () => void) => void
  /** The placeholder's entrance (the thread composer holds it while a prompt flies off the card). */
  placeholderEnter?: PaintTransformProps
  /** The machine chip of a new chat (`composer/RunOnPicker.tsx`), before the agent and model chips. */
  machinePicker?: ReactNode
  /** Attachments upload to this machine's assets (a new chat that runs there); unset is the machine the user is at. When it
   *  changes, the attachments already there upload again to the new one (#432). */
  uploadMachine?: MachineId
  /** `uploadMachine` is offline: attachments upload to the machine the user is at instead, where a send queued for it keeps
   *  them until it is back (#446), and move to it once it is. */
  uploadWaits?: boolean
  /** The machine a new chat runs on when it is not this one: the agent picker lists that machine's agents and sign-ins. */
  agentsOn?: string
  /** The chat runs in a sandbox: `providers` are its agents and `accounts` empty. */
  inSandbox?: boolean
  /** A new thread that will work in a sandbox: nothing of it is in the project's folder here. */
  startsInSandbox?: boolean
  /** In a sandbox: the agents that wait for a sign-in. */
  sandboxSignInsMissing?: readonly ProviderKind[]
  /** In a sandbox: the agents that can sign in either way there, or whose sign-in was chosen. */
  sandboxSignIns?: SandboxSignInRows
  /** The machine the machine chip names for a new chat, and its own project id: `/`, `$` and `@` read that machine's lists. */
  listsOn?: { id: MachineId; projectId?: ProjectId }
}

/** Where the prompt was when Send was pressed (window coordinates; `ComposerViewProps.launch`). */
export interface ComposerSnapshot {
  card: LayoutRect | null
  editor: LayoutRect | null
  text: string
  /** Visual lines in the editor. */
  lines: number
  /** The editor had more lines than it shows. */
  scrolled: boolean
  images: { id: string; src: string; rect: LayoutRect }[]
}

const MIN_ROWS = 2
const LINE_HEIGHT = 19.6
/** Share of the window height the text field may take (`max-h-[40vh]`). */
const MAX_FIELD_SHARE = 0.4

export function ComposerView(input: ComposerViewProps) {
  const compact = usePaneCompact()
  // The field stops growing at 40% of the window and scrolls inside beyond that, so a long draft never covers the thread.
  const maxRows = Math.max(MIN_ROWS, Math.floor((useNativeWindowSize().height * MAX_FIELD_SHARE) / LINE_HEIGHT))
  const pane = usePaneAccess()
  const props = { ...input, draftKey: `${pane.id}:${input.draftKey}`, readOnly: input.readOnly || pane.frozen }
  const measureOverlay = useMeasureComposerOverlay()
  const t = useTheme()
  const g = useGlass()
  const renderer = useGpuixRequired()
  const { running, provider, providers, model, effort, mode } = props
  const connected = useApp((s) => s.status === 'open')
  const saved = drafts.get(props.draftKey)
  const [text, setText] = useState(saved?.text ?? '')
  const [attachments, setAttachments] = useState<Attachment[]>(saved?.attachments ?? [])
  const sendingFiles = useUploads(uploads, props.draftKey)
  const machines = useMachines()
  // What the composer holds or is uploading, read by the add paths so a repeat is skipped even mid-upload.
  const attachmentsNow = useRef(attachments)
  attachmentsNow.current = attachments
  // Attachments uploading again to the machine a new chat moved to (#432): each tile dims until its copy is there. While that
  // machine is away they stay on (or move to) the machine the user is at, which keeps them for a queued send (#446).
  const uploadMachine = props.uploadWaits ? undefined : props.uploadMachine
  const uploadTo = uploadMachine ?? ''
  const [moving, setMoving] = useState<ReadonlyMap<string, number>>(() => new Map())
  const movingNow = useRef(new Set<string>())
  const uploadOn = uploadMachine ?? (props.uploadWaits ? undefined : (props.thread as StateThread | undefined)?.machineId)
  const uploadTarget: UploadTarget = {
    ...(props.currentThreadId ? { threadId: props.currentThreadId } : {}),
    ...(uploadMachine ? { machineId: uploadMachine } : {}),
    ...(uploadOn ? { machine: machineName(uploadOn) } : {}),
  }
  const uploading = moving.size + sendingFiles.filter((u) => !u.error).length
  const stopped = sendingFiles.find((u) => u.error)
  const reachable = uploadOn ? machines.some((m) => m.machineId === uploadOn && !m.offline) : connected
  useEffect(() => { if (reachable) void uploads.resume(props.draftKey, uploadTarget) }, [reachable, props.draftKey])
  useLayoutEffect(() => {
    const composer = { land: (file: Landed) => setAttachments((list) => landed(list, file)), refuse: setError }
    landings.set(props.draftKey, composer)
    return () => { if (landings.get(props.draftKey) === composer) landings.delete(props.draftKey) }
  }, [props.draftKey])
  // On a thread's page or the new chat the whole pane takes files (`composer/DropPane.tsx`); a composer elsewhere takes its own,
  // and its card shows the drag, eased by `DropHighlight`.
  const paneTakesDrops = useTakesDrops(!props.readOnly, (paths) => void addFiles(paths))
  const [dragOver, setDragOver] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const pastePending = useRef(false)
  // The pasted-secret catcher (`composer/SecretCatch.tsx`): while it holds a key, nothing is saved as a draft or sent.
  const [secretCatch, setSecretCatch] = useState<{ match: SecretMatch; phase: 'detected' | 'name' } | null>(null)
  const secretCatchRef = useRef(secretCatch)
  secretCatchRef.current = secretCatch
  const textNow = useRef(text)
  const submitLatest = useRef<() => Promise<void>>(async () => {})
  const [promptMode, setPromptMode] = useState<'queue' | 'steer'>('queue')
  const [changingModel, setChangingModel] = useState(false)
  const registerModelPicker = useCallback(
    (open: () => void) => (props.currentThreadId ? registerThreadModelPicker(props.currentThreadId, open) : undefined),
    [props.currentThreadId],
  )
  const editor = useRef<PublicInstance | null>(null)
  const tokenEditor = useRef<TokenTextareaHandle>(null)
  const card = useRef<PublicInstance | null>(null)
  // The completion list is as wide as the card. A layout observer feeds it: a synchronous bounds read returns nothing off macOS.
  const [cardWidth, setCardWidth] = useState<number | null>(null)
  useEffect(() => {
    const id = card.current?.id
    if (id == null) return
    return observeElementBounds(renderer, { id }, (event) => { if (event.rect) setCardWidth((old) => (old !== null && Math.abs(old - event.rect!.width) < 0.5 ? old : event.rect!.width)) })
  }, [renderer])
  const [selection, setSelection] = useState<InputSelection>({ start: text.length, end: text.length, reversed: false, composing: false })
  const readSelection = () => {
    if (!tokenEditor.current) return
    const next = tokenEditor.current.selection()
    setSelection(old => old.start === next.start && old.end === next.end && old.composing === next.composing && old.reversed === next.reversed ? old : next)
  }
  const edit = (start: number, end: number, replacement: string, added?: readonly TokenReference[]) => {
    if (!editor.current || props.readOnly) return false
    try {
      if (!tokenEditor.current?.edit(start, end, replacement, added)) return false
      readSelection()
      focusEditor()
      return true
    } catch (e) { setError(problemLine(e, { action: 'edit your message' })); return false }
  }
  const lastModelRefresh = useRef(0)
  const approvalDigit = useRef<string | null>(null)
  const steering = !!running && !!props.canSteer && promptMode === 'steer'

  useEffect(() => {
    // A caught key is never written to a draft: the text stays out of storage until the person chooses.
    if (secretCatch) return
    drafts.keep(props.draftKey, text, attachments)
  }, [text, attachments, props.draftKey, !!secretCatch])

  // The caught text left the draft (deleted, or edited into something else): the strip goes with it.
  useEffect(() => {
    textNow.current = text
    const current = secretCatchRef.current
    if (!current) return
    const again = findSecret(text)
    if (!again || again.value !== current.match.value) setSecretCatch(null)
    else if (again.start !== current.match.start || again.end !== current.match.end) setSecretCatch({ ...current, match: { ...current.match, start: again.start, end: again.end } })
  }, [text])

  const secretWorkspace = useMemo<SecretWorkspace | null>(
    // A sandbox that doesn't exist yet has no file to keep a key in, and the project's own folder is not where its agent looks.
    () => props.currentThreadId ? { thread_id: props.currentThreadId } : props.projectId && !props.startsInSandbox ? { project_id: props.projectId } : null,
    [props.currentThreadId, props.projectId, props.startsInSandbox],
  )
  const keepSecret = (send: boolean) => {
    const current = secretCatchRef.current
    if (!current) return
    keptSecrets.add(current.match.value)
    setSecretCatch(null)
    if (send) setTimeout(() => void submitLatest.current(), 0)
  }
  /** The key is in the file: its run in the text becomes a `$NAME` chip, which is all the agent receives. */
  const secretStored = (stored: StoredSecret) => {
    const current = secretCatchRef.current
    if (!current) return
    const located = findSecret(textNow.current)
    const match = located && located.value === current.match.value ? located : current.match
    const source = textNow.current
    const token = `$${stored.name}`
    const reference = completion.addChip(secretMentionPart({ key: stored.name, file: stored.file }), token)
    const lead = match.start > 0 && !/\s/.test(source[match.start - 1]!) ? ' ' : ''
    const trail = /\s/.test(source[match.end] ?? '') ? '' : ' '
    setSecretCatch(null)
    if (!edit(match.start, match.end, `${lead}${token}${trail}`, [reference])) {
      setText(`${source.slice(0, match.start)}${lead}${token}${trail}${source.slice(match.end)}`)
      focusEditor()
    }
    setFeedback(`Stored ${stored.name} in ${stored.file}${props.thread?.sandbox ? ' in the sandbox' : ''}${stored.gitignoreUpdated ? ' and added it to .gitignore' : ''}`)
  }

  // Automation: the native file picker cannot be driven, so a test run can name
  // files to attach on mount (`KYBERN_GPUIX_ATTACH=/a.png,/b.pdf`).
  useEffect(() => {
    const preset = process.env.KYBERN_GPUIX_ATTACH
    if (preset && connected) void addFiles(preset.split(','))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected])

  const empty = text.trim().length === 0 && attachments.length === 0
  const tileNodes = useRef(new Map<string, PublicInstance>())
  useEffect(() => { props.onEmptyChange?.(empty) }, [empty])
  useEffect(() => { setComposerEmpty(props.draftKey, empty); return () => setComposerEmpty(props.draftKey, true) }, [props.draftKey, empty])
  const sessionModes = sessionPermissionModes(provider?.kind, props.thread?.provider.kind === provider?.kind ? props.thread?.provider_session_id : null)
  const allowedModes = sessionModes ?? providers.find((p) => p.kind === provider?.kind)?.supported_permission_modes
  const permissionUnsupported = !!allowedModes && !allowedModes.includes(mode)
  const disabledReason = secretCatch ? 'Choose what to do with the key first.' : !connected ? 'Reconnect to send a message.' : props.readOnly ? 'This conversation is read-only.' : props.sendDisabled ? props.sendDisabledReason ?? 'Sending is unavailable.' : permissionUnsupported ? 'Choose a permission mode supported by this agent.' : sending ? 'Sending…' : uploading > 0 ? 'Wait for attachments to finish uploading.' : stopped ? 'Try the file that didn’t upload again, or remove it.' : empty && !props.allowEmptySend ? 'Write a message or attach a file.' : null
  const canSend = !disabledReason

  const focusEditor = () => {
    if (editor.current) renderer.focusElement?.(editor.current.id)
  }
  useEffect(() => { props.focusRef?.(focusEditor) })

  const attachmentRefs = useMemo<AttachmentReference[]>(
    () => attachments.map((a) => ({ token: `@${a.label}`, part: { type: 'attachment', asset_id: a.asset ?? a.id, name: a.name, media_type: a.media_type, size: a.size } })),
    [attachments],
  )
  // The @ list names a pasted image by its number ("Pasted image 1") and shows it as a thumbnail; the upload keeps its own name.
  const attachmentViews = useMemo(() => new Map(attachments.map((a): [string, AttachmentView] => [a.label, attachmentView(a)])), [attachments])
  const threadCommands = useThreadCommands(props.thread ?? null, () => void addFiles())
  const inSandbox = !!props.thread?.sandbox || !!props.startsInSandbox
  const completion = useCompletion({
    draftKey: props.draftKey,
    text,
    setText,
    caret: selection.reversed ? selection.start : selection.end,
    composing: selection.composing || selection.start !== selection.end,
    edit,
    projectId: props.projectId,
    ...(props.listsOn ? { machine: props.listsOn } : {}),
    provider: provider ?? undefined,
    currentThreadId: props.currentThreadId,
    inSandbox,
    attachments: attachmentRefs,
    attachmentViews,
    commands: props.thread ? threadCommands : [
      { name: 'resume', hint: 'Continue a saved session', icon: G.clock, run: () => setNav({ sessions: { projectId: props.projectId ?? null } }) },
      { name: 'sessions', hint: 'Browse saved sessions', icon: G.clock, run: () => setNav({ sessions: { projectId: props.projectId ?? null } }) },
      { name: 'attach', hint: 'Attach files or images', icon: G.paperclip, run: () => void addFiles() },
      { name: 'settings', hint: 'Open settings', icon: N.settings, run: () => setNav({ settingsOpen: true }) },
      { name: 'usage', hint: 'Review token usage and cost', icon: N.usage, run: () => goPage('usage') },
    ],
  })

  /** The keys of the request on screen (a summoned card, the rows of an approval, a question's block), or null. The password
   *  prompt registers none, so typing stays typing. */
  const cardRoute = (approval: ApprovalRequest | undefined) => {
    const custom = approval && approval.thread_id === props.currentThreadId ? cardKeyHandler(approval.id) : undefined
    if (custom) return custom
    return approval && isRowCard(approval) ? (key: string) => handleCardKey(approval, props.currentThreadId!, key) : null
  }
  /** ↑ ↓ in the empty composer hand the keyboard to the card. The editor takes the arrows, so they never reach the window. */
  const arrowToCard = (key: string): boolean => {
    if (!empty || sending || !props.currentThreadId) return false
    const route = cardRoute(pane.get().open.pendingApprovals[0])
    if (!route) return agentCardKey(props.currentThreadId, key)
    focusCard()
    return route(key)
  }

  // Scope approval shortcuts strictly to this editor. Native events cannot
  // prevent text insertion, so consume only the exact digit below.
  useEffect(() => addWindowKeyHandler((e) => {
    approvalDigit.current = null
    const m = e.modifiers
    if (m?.cmd || m?.alt || m?.ctrl || m?.shift) return false
    if (!empty || sending || !props.currentThreadId || !/^([1-9]|escape)$/.test(e.key ?? '')) return false
    const threadId = props.currentThreadId
    const route = cardRoute(pane.get().open.pendingApprovals[0]) ?? (hasAgentCard(threadId) ? (key: string) => agentCardKey(threadId, key) : null)
    if (!route) return false
    // Last: off macOS the focus query waits on the UI thread, and this runs for every key typed anywhere.
    if (pane.frozen || !editor.current || renderer.getFocusedElementId?.() !== editor.current.id) return false
    // Return is never taken from the composer, so a stray Enter cannot approve anything.
    if (!route(e.key!)) return false
    keyboardAnswer()
    if (!/^[1-9]$/.test(e.key!)) return true
    // GPUIX delivers events asynchronously and cannot prevent the native insertion: the change that brings exactly this digit
    // takes it out again (`onChange`), whenever it arrives. The next key ends the wait, so later typing is never removed.
    approvalDigit.current = e.key!
    return true
  }), [renderer, completion, empty, sending, props.currentThreadId])

  // A card waiting for a pause (`requests/typingGuard.ts`) opens at once on Esc in the composer; a password or secret never does.
  useEffect(() => addWindowKeyHandler((e) => {
    const m = e.modifiers
    if (e.key !== 'escape' || m?.cmd || m?.alt || m?.ctrl || m?.shift) return false
    // An open `@ $ /` menu takes Esc first: it closes the menu, not the composer.
    if (completion.open || pane.frozen || secretCatchRef.current || kitOverlayOpen() || !editor.current || renderer.getFocusedElementId?.() !== editor.current.id) return false
    const approval = pane.get().open.pendingApprovals[0]
    return !!approval && approval.thread_id === props.currentThreadId && openHeldCard(approval)
  }), [renderer, pane.frozen, props.currentThreadId, completion.open])

  const buildParts = (): ContentPart[] => {
    const parts = completion.buildParts()
    // Attachments the prompt never mentions keep their place at the end.
    const placed = new Set(parts.flatMap((part) => (part.type === 'attachment' ? [part.asset_id] : [])))
    for (const r of attachmentRefs) if (r.part.type === 'attachment' && !placed.has(r.part.asset_id)) parts.push(r.part)
    return parts
  }

  const submit = async (delivery: 'queue' | 'steer' = promptMode) => {
    if (!canSend || secretCatchRef.current || tokenEditor.current?.selection().composing) return
    if (props.beforeSend && !props.beforeSend()) return
    if (permissionUnsupported) {
      setError('Choose a supported permission mode for the selected agent before sending.')
      return
    }
    // The message leaves the composer on this frame; the send runs behind it. Thread sends show at once as a pending
    // bubble and report a rejection there (`composer/pending.ts`); other callers get the draft back with the error.
    const parts = buildParts(), draft = { text, attachments }
    rememberSentDraft(parts, { text, attachments, references: completion.snapshot() })
    // The new chat keeps the prompt where it is until the thread exists; the thread page then carries it off.
    const hold = !!props.launch
    if (hold) markLaunchEnter()
    const snapshot = hold ? snapshotNow() : undefined
    setSending(true)
    setError(null)
    if (!hold) {
      setText('')
      setAttachments([])
      drafts.drop(props.draftKey)
    }
    focusEditor()
    try {
      await props.onSend({ parts }, running ? (delivery === 'steer' && props.canSteer ? 'steer' : 'queue') : 'send', snapshot)
      // A message the person sent, steered or queued: the star prompt's count (`shell/starPrompt.ts`).
      countComposerSend()
      completion.reset()
      if (hold) {
        // The page has usually switched already; clear what this composer saved so the next new chat starts empty.
        drafts.drop(props.draftKey, true)
        setText('')
        setAttachments([])
      }
    } catch (e) {
      // Only into an empty composer: what was typed meanwhile is never overwritten.
      setText((current) => current || draft.text)
      setAttachments((current) => (current.length ? current : draft.attachments))
      // Plain words for what went wrong and what to do; the draft is back in the box, so say so.
      const problem = describe(e, { action: 'send your message' })
      setError(`${problem.title}. ${problem.body} Your message is saved.`)
    } finally {
      setSending(false)
    }
  }
  submitLatest.current = () => submit()
  /** Where the card, the editor and the image tiles are (`launch`); one bounds read each, never per frame. */
  const snapshotNow = (): ComposerSnapshot => {
    const bounds = (node: PublicInstance | null | undefined) => (node ? renderer.getElementBounds?.(node.id) ?? null : null)
    const editorRect = bounds(editor.current)
    const lines = editorRect ? Math.max(1, Math.round(editorRect.height / LINE_HEIGHT)) : 1
    const shown = Math.max(1, text.split('\n').length)
    return {
      card: bounds(card.current),
      editor: editorRect,
      text,
      lines,
      scrolled: lines >= maxRows && shown > lines,
      images: attachments.flatMap((a) => {
        if (!isShownImage(a.media_type)) return []
        const rect = bounds(tileNodes.current.get(a.id))
        // The image paints inside the tile's 1 px border.
        return rect ? [{ id: a.id, src: a.path, rect: { x: rect.x + 1, y: rect.y + 1, width: rect.width - 2, height: rect.height - 2 } }] : []
      }),
    }
  }

  useEffect(() => onComposerRestore(props.draftKey, (draft) => {
    // A label the draft's own attachments took meanwhile is renumbered, in the restored text too.
    const taken = attachmentsNow.current.map((a) => a.label), renamed = new Map<string, string>()
    const restored = draft.attachments.filter((a) => !attachmentsNow.current.some((b) => b.id === a.id)).map((a) => {
      if (!taken.includes(a.label)) { taken.push(a.label); return a }
      const label = nextAttachmentLabel(a.media_type, [...taken, ...draft.attachments.map((b) => b.label)])
      taken.push(label); renamed.set(a.label, label)
      return { ...a, label }
    })
    const text = renamed.size ? draft.text.replace(/@([A-Za-z]+\d+)\b/g, (token, label: string) => (renamed.has(label) ? `@${renamed.get(label)}` : token)) : draft.text
    setText((current) => (current.trim() ? `${current}\n\n${text}` : text))
    if (restored.length) setAttachments((list) => [...list, ...restored])
    if (draft.references) completion.restore(draft.references)
    focusEditor()
  }), [props.draftKey])

  // An element ⌥-clicked in the Preview or a visual lands here as a chip at the caret (`pick/hub.ts`).
  const insertChip = (part: MentionPart) => {
    if (props.readOnly) return
    const reference = createComposerMentionReference(part, completion.snapshot().mentions)
    const chip = completion.addChip(part, reference.token)
    const source = textNow.current
    const at = tokenEditor.current?.selection().end ?? source.length
    const lead = at > 0 && !/\s/.test(source[at - 1]!) ? ' ' : ''
    const trail = /\s/.test(source[at] ?? '') ? '' : ' '
    // A composer whose tab is behind another has no laid-out editor to edit: the text state takes the chip instead.
    if (!edit(at, at, `${lead}${reference.token}${trail}`, [chip])) setText(`${source.slice(0, at)}${lead}${reference.token}${trail}${source.slice(at)}`)
  }
  /** The + menu gives the focus back to its button as it closes; what it puts in the message comes after that. */
  const afterMenu = (work: () => void) => { setTimeout(work, 0) }
  /** The + menu's Mention and Command: types the mark, which opens its list. */
  const openList = (mark: '@' | '/') => afterMenu(() => {
    const at = tokenEditor.current?.selection().end ?? textNow.current.length
    edit(at, at, `${at > 0 && !/\s/.test(textNow.current[at - 1]!) ? ' ' : ''}${mark}`)
  })
  const insertChipLatest = useRef(insertChip)
  insertChipLatest.current = insertChip
  useEffect(() => onComposerInsertChip(props.draftKey, part => insertChipLatest.current(part)), [props.draftKey])

  // A new chat's machine changed after its attachments uploaded: they upload again there, or the chat would get only their
  // names (#432). One that fails keeps its error here; the daemon refuses a send that still names it.
  useEffect(() => {
    if (props.readOnly) return
    for (const a of attachments) {
      if ((a.machine ?? '') === uploadTo || movingNow.current.has(a.id)) continue
      const target = uploadTo
      movingNow.current.add(a.id)
      const part = (value: number) => setMoving((ids) => new Map(ids).set(a.id, value))
      part(0)
      let shown = 0
      void uploadAgain(a, props.currentThreadId, uploadMachine, (value) => { if (value - shown >= 0.02) { shown = value; part(value) } })
        .then((info) => setAttachments((list) => list.map((b) => (b.id === a.id ? { ...b, asset: info.id, machine: target } : b))))
        .catch((e) => setError(uploadFailure(e, a.name, uploadMachine && machineName(uploadMachine))))
        .finally(() => {
          movingNow.current.delete(a.id)
          setMoving((ids) => { const next = new Map(ids); next.delete(a.id); return next })
        })
    }
  }, [uploadTo, attachments, props.readOnly])

  const addClipboardImage = async (image: ClipboardImage) => {
    focusEditor()
    const name = image.name ?? 'pasted-image.png', hash = contentHash(image.data)
    if ([...attachmentsNow.current, ...uploads.of(props.draftKey)].some((a) => a.hash === hash)) { setFeedback(alreadyAttachedText([image.name ?? 'This image'])); return }
    setError(null)
    await uploads.addImage(props.draftKey, { name, mediaType: image.mediaType, data: image.data, hash }, uploadTarget)
  }

  const attachLatest = useRef(addClipboardImage)
  attachLatest.current = addClipboardImage
  useEffect(() => onComposerAttach(props.draftKey, (image) => void attachLatest.current(image)), [props.draftKey])

  const addFiles = async (picked?: string[]) => {
    const paths = picked ?? (await renderer.promptForPaths?.({ files: true, multiple: true, prompt: 'Attach' }))
    if (!paths?.length) return
    // At once, not when the files have arrived: by then the person may be typing somewhere else.
    focusEditor()
    // A file already attached (or on its way) is not attached again, however its path is spelled (`fileKey`).
    const { fresh, duplicates } = newFiles([...attachmentsNow.current, ...uploads.of(props.draftKey)], paths)
    setFeedback(duplicates.length ? alreadyAttachedText(duplicates.map(fileName)) : null)
    if (!fresh.length) return
    setError(null)
    await uploads.addFiles(props.draftKey, fresh, uploadTarget)
  }

  // ---- model trigger ----
  const status = provider ? providers.find((p) => p.kind === provider.kind) : undefined
  const models = status?.models ?? []
  const current = model ? findModel(models, model) : models.find((m) => m.is_default)
  const traits = triggerTraits(current, model)
  const qualifier = modelQualifier(models, current)
  const effortLabel = effort ?? selectorEffort(current, model) ?? selectedVariant(current, model)?.default_effort ?? current?.default_effort ?? null
  const canPickModel = !!props.onModelChange
  const canReload = canPickModel && !!status?.available && status.supports_model_switch && !props.inSandbox
  const canPickProvider = !!props.onProviderChange
  const busyRun = async (work: () => Promise<void>) => {
    if (changingModel) return false
    setChangingModel(true)
    try {
      await work()
      return true
    } catch (e) {
      setError(problemLine(e, { action: 'change the model' }))
      return false
    } finally {
      setChangingModel(false)
    }
  }

  const triggerAccount = provider && provider.instance !== 'default' ? props.accounts.find(a => a.provider.kind === provider.kind && a.provider.instance === provider.instance) ?? null : null
  const modelName = current?.display_name ?? (model ? uncataloguedName(model) : provider ? PROVIDER_LABEL[provider.kind] : '')

  return (
    <div ref={measureOverlay} testId="composer-overlay" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', maxWidth: 736 }}>
      {props.above}
      <PanelPresence show={!!secretCatch}>
        <PanelEnter>
          {secretCatch && (secretCatch.phase === 'detected' || !secretWorkspace
            ? <SecretDetected match={secretCatch.match} workspace={secretWorkspace} nowhere={props.startsInSandbox ? 'Start the thread first, then paste the key' : 'Open a project to store it privately'} onKeep={() => keepSecret(false)} onStore={() => setSecretCatch({ ...secretCatch, phase: 'name' })} />
            : <SecretNameForm key={secretCatch.match.value.length} match={secretCatch.match} workspace={secretWorkspace} sandbox={props.thread?.sandbox ?? undefined} onCancel={() => { setSecretCatch({ ...secretCatch, phase: 'detected' }); focusEditor() }} onStored={secretStored} />)}
        </PanelEnter>
      </PanelPresence>
      <div
        ref={(el) => {
          card.current = el
        }}
        testId="composer-drop-zone"
        {...(paneTakesDrops ? {} : {
          onFileDragChange: (e: EventPayload) => { wakePointer(renderer, e); setDragOver(!!e.hovered && !props.readOnly) },
          onFileDrop: (e: EventPayload) => {
            setDragOver(false)
            if (!props.readOnly && e.paths?.length) void addFiles(e.paths)
          },
        })}
        // Whole-window glass (`platform/glass.ts`): the frost tint over a scene blur, a hairline rim and a top highlight, no shadow.
        backdrop={frostBackdrop(g, 'composer', compact ? 14 : COMPOSER_RADIUS)}
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          borderRadius: compact ? 14 : COMPOSER_RADIUS,
          borderWidth: 1,
          borderColor: g.on ? g.frostRim : t.variant === 'dark' ? 'rgba(252, 252, 252, 0.052)' : 'rgba(13, 13, 13, 0.076)',
          backgroundColor: frostFill(g, 'composer', t.glass.composer),
        }}
      >
        <GlassEdge radius={compact ? 14 : COMPOSER_RADIUS} color={g.frostHighlight} />
        {completion.menu(cardWidth)}
        {/* `dragOver && border-[color:var(--color-border-focus)]` with the card's `transition-colors duration-200`. */}
        <DropHighlight over={dragOver} radius={compact ? 14 : COMPOSER_RADIUS} color={t.v('--color-border-focus')} />
        <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 14, paddingBottom: 8, paddingLeft: 16, paddingRight: 16 }}>
          <Attachments
            items={attachments}
            uploads={sendingFiles}
            moving={moving}
            onCancel={(upload) => uploads.cancel(props.draftKey, upload.id)}
            onRetry={(upload) => uploads.retry(props.draftKey, upload.id, uploadTarget)}
            onRemove={(a) => setAttachments((list) => list.filter((item) => item.id !== a.id))}
            onPreviewClose={focusEditor}
            tileNodes={tileNodes.current}
          />
          <div style={{ position: 'relative', display: 'flex' }}>
            {/* GPUIX paints its own placeholder in a fixed grey; this one is the kit's muted × 40%. */}
            {!text && (
              <div testId="composer-placeholder" paintTransform={props.placeholderEnter} style={{ position: 'absolute', top: 0, left: 0, right: 0, pointerEvents: 'none' }}>
                <Label color={muted(t, 0.4)} lineHeight={19.6} truncate>
                  {props.placeholder ?? DEFAULT_PLACEHOLDER}
                </Label>
              </div>
            )}
            <TokenTextarea
              editorRef={tokenEditor}
              onEditorError={setError}
              wash={secretCatch?.phase === 'detected' ? { start: secretCatch.match.start, end: secretCatch.match.end } : null}
              references={[...completion.tokens, ...attachmentRefs.map(r => ({ token: r.token, label: r.token.slice(1), icon: tokenIcon('attachment', r.token) }))]}
              nativeRef={(el) => {
                editor.current = el
              }}
              interceptKeys={['up', 'down', 'left', 'right', 'home', 'end', 'enter', 'tab', 'escape', 'v']}
              testId="composer"
              autoFocus={!pane.frozen && getFocusedPaneId() === pane.id}
              onFocus={() => { if (!pane.frozen) focusPane(pane.id) }}
              value={text}
              readOnly={props.readOnly || (!!props.launch && sending)}
              minRows={MIN_ROWS}
              maxRows={maxRows}
              onClick={readSelection}
              onChange={(e) => {
                readSelection()
                setFeedback(pastePending.current ? 'Pasted text' : null)
                pastePending.current = false
                if (approvalDigit.current && e.value === approvalDigit.current) {
                  approvalDigit.current = null
                  // Out of the native field itself: `value` is still '', so setting it again would change nothing there and
                  // the digit would start the next message.
                  if (!tokenEditor.current?.edit(0, 1, '')) setText('')
                } else {
                  const next = e.value ?? ''
                  // Every way text arrives (⌘V, the menu, a drop) comes through here, so the scan reads what was inserted.
                  const hit = props.readOnly || secretCatchRef.current ? null : scanInsert(textNow.current, next)
                  if (hit && !keptSecrets.has(hit.value)) setSecretCatch({ match: hit, phase: 'detected' })
                  textNow.current = next
                  if (next) leaveAgentCard()
                  // A card waiting for a pause (`requests/typingGuard.ts`) starts its idle window over.
                  noteKeystroke()
                  setText(next)
                }
                if (error) setError(null)
              }}
              onKeyDown={(e) => {
                readSelection()
                // Not with Alt: Windows sends AltGr as Ctrl+Alt (Hungarian AltGr+V is `@`), which is text, not a paste.
                if (isPrimaryChord(e.modifiers, { shift: 'any' }) && e.key === 'v' && !props.readOnly) {
                  try {
                    const payload = clipboardAttachments(renderer)
                    if (payload.paths.length || payload.image) {
                      e.preventDefault()
                      if (payload.paths.length) void addFiles(payload.paths)
                      else void addClipboardImage(payload.image!)
                      return
                    }
                  } catch (error) { setError(problemLine(error, { action: 'paste' })) }
                  pastePending.current = true
                }
                // Native navigation is applied after the key notification.
                if (['left', 'right', 'up', 'down', 'home', 'end'].includes(e.key ?? '')) setTimeout(readSelection, 32)
                // Marked IME input bypasses native interception. Do not turn
                // its ordinary key notification into a completion or send.
                if (['up', 'down', 'enter', 'tab', 'escape'].includes(e.key ?? '') && (e as typeof e & { requestId?: number }).requestId == null) return
                // A caught key: ↵ goes to the name form (the message is not sent: a key must not go out by habit), ⌘↵ keeps it
                // as text and sends, Esc keeps it as text.
                const caught = secretCatchRef.current
                if (caught && e.key === 'enter' && isPrimary(e.modifiers)) { e.preventDefault(); keepSecret(true); return }
                if (caught?.phase === 'detected' && e.key === 'enter' && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.ctrl) {
                  e.preventDefault()
                  if (secretWorkspace) setSecretCatch({ ...caught, phase: 'name' })
                  return
                }
                if (caught && e.key === 'escape') { e.preventDefault(); keepSecret(false); return }
                // ⌘↵ (Ctrl+Enter off macOS) steers even when a completion menu is open.
                if (e.key === 'enter' && isPrimary(e.modifiers) && !e.modifiers?.shift) {
                  e.preventDefault()
                  void submit(running ? 'steer' : promptMode)
                  return
                }
                if ((e.key === 'up' || e.key === 'down') && (e.modifiers?.cmd || e.modifiers?.alt || e.modifiers?.ctrl || e.modifiers?.shift)) return
                if (completion.onKey(e.key ?? '', !!e.modifiers?.shift, !!e.modifiers?.ctrl, !!(e.modifiers?.alt || e.modifiers?.cmd))) {
                  e.preventDefault()
                  return
                }
                if ((e.key === 'up' || e.key === 'down') && arrowToCard(e.key)) {
                  e.preventDefault()
                  return
                }
                if (e.key === 'down' && empty && props.onEmptyDown?.()) {
                  e.preventDefault()
                  return
                }
                if (e.key === 'enter' && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.ctrl) {
                  e.preventDefault()
                  if (empty && !sending && props.currentThreadId && agentCardKey(props.currentThreadId, 'enter')) return
                  void submit()
                }
              }}
              onSubmit={() => { void submit() }}
              theme={{ caret: t.text }}
              style={{ width: '100%', fontSize: CHIP_FONT_SIZE, lineHeight: LINE_HEIGHT, color: t.text, fontFamily: FONT_UI, opacity: connected ? 1 : 0.6 }}
            />
          </div>
          {feedback && !error && !stopped && <div testId="composer-feedback"><Label color={muted(t, 0.6)} size={12}>{feedback}</Label></div>}
          {(error ?? stopped?.error) && (
            <div testId="composer-error" style={{ display: 'flex', paddingTop: 6 }}>
              <Para color={t.red} size={12} lineHeight={16}>
                {(error ?? stopped?.error)!}
              </Para>
            </div>
          )}
        </div>
        <FooterRow style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, paddingLeft: 12, paddingRight: 12, paddingBottom: 12, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, minWidth: 0 }}>
            <Menu
              testId="composer-plus"
              side="top"
              align="start"
              minWidth={232}
              trigger={(open) => (
                <IconButton icon="plus" label="Add" active={open} />
              )}
            >
              <MenuItem id="files" testId="add-files" icon={G.paperclip} label="Image, video or file…" onSelect={() => void addFiles()} />
              <MenuItem id="mention" testId="add-mention" icon={G.at} label="Mention" shortcut="@" disabled={props.readOnly} onSelect={() => openList('@')} />
              <MenuItem id="command" testId="add-command" icon={G.slash} label="Command or skill" shortcut="/" disabled={props.readOnly} onSelect={() => openList('/')} />
              <MenuSeparator />
              <MenuSub id="tools" testId="add-tools" icon={G.tools} label="Kybern tools" width={276} disabled={props.readOnly}>
                {TOOLS.filter((tool) => tool.id !== 'computer' || !inSandbox).map((tool) => (
                  <MenuItem key={tool.id} id={tool.id} testId={`add-tool-${tool.id}`} icon={tool.icon} label={tool.label} description={tool.does} onSelect={() => afterMenu(() => insertChip(toolMentionPart(tool.id, tool.label)))} />
                ))}
              </MenuSub>
              {clipboardSources(inNetwork(machines)).length > 0 && (
                <MenuSub id="paste-from" testId="add-paste-from" icon={G.clipboardPaste} label="Paste from" disabled={props.readOnly}>
                  {clipboardSources(inNetwork(machines)).map((source) => (
                    <MenuItem key={source.machineId} id={source.machineId} testId={`clipboard-paste-${source.machineId}`} iconNode={<MachineBadge glyph={glyphOfMachine(source.machineId)} size={16} />} label={source.name} onSelect={() => void readClipboardFrom(source).then((text) => { if (text !== null && edit(selection.start, selection.end, text)) setFeedback('Pasted text') })} />
                  ))}
                </MenuSub>
              )}
              {sendTargets(inNetwork(machines)).length > 0 && (
                <MenuSub id="send-to" testId="add-send-to" icon={G.clipboardSend} label="Send clipboard to">
                  {sendTargets(inNetwork(machines)).map((target) => (
                    <MenuItem key={target.machineId} id={target.machineId} testId={`clipboard-send-${target.machineId}`} iconNode={<MachineBadge glyph={glyphOfMachine(target.machineId)} size={16} />} label={target.name} onSelect={() => void sendClipboardTo(target)} />
                  ))}
                </MenuSub>
              )}
            </Menu>
            <PermissionPicker locked={props.lockMode} mode={mode} kind={provider?.kind} status={status} offered={sessionModes} onChange={props.onModeChange} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4, flexGrow: 1, minWidth: 0 }}>
            {props.machinePicker}
            {provider && props.currentThreadId && <StatusGlyph provider={provider} running={running} sandbox={!!props.thread?.sandbox} />}
            {provider && (
              <ModelPicker
                provider={provider}
                providers={providers}
                {...(props.agentsOn ? { machineName: props.agentsOn } : {})}
                {...(props.inSandbox ? { inSandbox: true } : {})}
                {...(props.sandboxSignInsMissing ? { sandboxSignInsMissing: props.sandboxSignInsMissing } : {})}
                {...(props.sandboxSignIns ? { sandboxSignIns: props.sandboxSignIns } : {})}
                model={model}
                effort={effort}
                canPickModel={canPickModel}
                canPickProvider={canPickProvider}
                canReload={canReload}
                loading={props.catalogLoading}
                busy={changingModel}
                accounts={props.accounts}
                accountInstance={provider.instance}
                accountFollowsDefaults={props.accountFollowsDefaults}
                accountKept={props.accountKept}
                onAccountChange={props.onAccountChange ? (instance) => busyRun(() => props.onAccountChange!(instance)) : undefined}
                onRegisterOpen={props.currentThreadId ? registerModelPicker : undefined}
                onOpenChange={(open) => {
                  // Self-heal a stale catalog without re-probing on every open.
                  if (!open || !canReload || Date.now() - lastModelRefresh.current < 60_000) return
                  lastModelRefresh.current = Date.now()
                  void props.onReloadModels(false).catch(() => {})
                }}
                onModelChange={(next, nextEffort) => busyRun(() => props.onModelChange!(next || undefined, nextEffort))}
                onEffortChange={(next) => busyRun(() => props.onModelChange!(variantSelector(current, model) ?? model ?? undefined, next))}
                onProviderChange={(next, choice) => busyRun(() => props.onProviderChange!(next, choice))}
                onReload={() => {
                  lastModelRefresh.current = Date.now()
                  void props.onReloadModels(true).catch((e) => setError(problemLine(e, { action: 'reload the models' })))
                }}
                lead={accountLead(provider.kind, triggerAccount)}
                label={(color) => (
                  <ModelTriggerLabel
                    color={color}
                    account={triggerAccount}
                    model={modelName}
                    qualifier={qualifier}
                    fast={traits.fast}
                    effort={(current?.display_name ?? model) && effortLabel ? formatEffort(effortLabel) : null}
                    traits={traits.labels}
                  />
                )}
              />
            )}
            {running && props.canSteer !== undefined && (
              <RunningControls
                sending={sending}
                steering={steering}
                canSend={canSend}
                canSteer={!!props.canSteer}
                onSubmit={() => void submit()}
                onPromptMode={setPromptMode}
              />
            )}
            <SendButton running={!!running && !props.starting} sending={sending || !!props.starting} canSend={canSend} steering={steering} disabledReason={disabledReason} onSubmit={() => void submit()} onStop={props.onStop} />
          </div>
        </FooterRow>
      </div>
    </div>
  )
}

/**
 * One button for send, sending and stop, so the glyph can cross-swap (`IconSwap`: the arrow shrinks and blurs out while the
 * spinner or the stop square grows in). A keyboard send still swaps because it reports state, not navigation, and never delays input.
 */
export function SendButton({ running, sending, canSend, steering, disabledReason, onSubmit, onStop }: { running: boolean; sending: boolean; canSend: boolean; steering: boolean; disabledReason?: string | null; onSubmit: () => void; onStop?: () => void }) {
  const c = useControls()
  const inactive = !running && !sending && !canSend
  const glyph = inactive ? c.disabled.fg : c.send.fg
  return (
    <Tip label={running ? 'Stop generation' : disabledReason ?? (steering ? 'Steer now ⌘↵' : 'Send ↵')}>
      <RoundButton testId={running ? 'stop' : 'send'} disabled={running ? false : !canSend} inactive={inactive} onClick={running ? onStop : onSubmit}>
        {/* `IconSwap` arrow ↔ spinner while sending, arrow ↔ stop square while the thread runs (`Composer.tsx:1441`); the spinner is the shared-clock loader. */}
        <SwapOnChange kind="icon" active={running ? 'stop' : sending ? 'sending' : 'send'} style={{ width: 20, height: 20 }}>
          {running ? <Icon source={G.stop} size={10} color={glyph} /> : sending ? <MatrixLoader rgb={rgbOf(glyph)} alpha={1} gap={1.5} /> : <Icon name="send" size={18} color={glyph} />}
        </SwapOnChange>
      </RoundButton>
    </Tip>
  )
}

/** `#rrggbb` or `rgb(r, g, b)` as a tuple (the loader's dot colour on the ink button). */
function rgbOf(color: string): [number, number, number] {
  const hex = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i)
  if (hex) return [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16)]
  const [r = 0, g = 0, b = 0] = (color.match(/[\d.]+/g) ?? []).map(Number)
  return [r, g, b]
}

/**
 * Direction C Send (`useControls().send`): a 32 px circle (28 in a split pane) in the accent tint with the tinted glyph; an inactive
 * Send drops to the disabled fill and glyph. Stop is the same circle. It still grows to 1.05 on hover and squashes on press.
 */
function RoundButton({ children, disabled, inactive, onClick, onMouseEnter, onMouseLeave, onMouseDown, onFocus, onBlur, onKeyDown, testId }: {
  children: ReactNode
  disabled?: boolean
  /** Looks switched off (a Send with nothing to send); a sending Send is disabled but keeps its tint. */
  inactive?: boolean
  onClick?: () => void
  /** The tooltip trigger's handlers (`Tip` clones them onto its child). */
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  onMouseDown?: () => void
  onFocus?: () => void
  onBlur?: () => void
  onKeyDown?: (event: { key?: string }) => void
  testId: string
}) {
  const c = useControls()
  const [hover, setHover] = useState(false)
  // `surfaceMode === "split" && "!size-7"`: 28px in a split pane.
  const size = usePaneCompact() ? 28 : 32
  return (
    <div
      testId={testId}
      role="button"
      aria-disabled={disabled}
      onClick={disabled ? undefined : onClick}
      onMouseEnter={() => { setHover(true); onMouseEnter?.() }}
      onMouseLeave={() => { setHover(false); onMouseLeave?.() }}
      onMouseDown={onMouseDown}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      paintTransform={hoverPressTransform(hover && !disabled, !disabled)}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: size / 2,
        flexShrink: 0,
        backgroundColor: inactive ? c.disabled.bg : c.send.bg,
        cursor: disabled ? 'default' : 'pointer',
        ...(disabled ? {} : { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }),
      }}
    >
      {children}
    </div>
  )
}

/** Queue / Steer now and the delivery menu (`Composer.tsx:1364-1402`). */
function RunningControls({
  sending,
  steering,
  canSend,
  canSteer,
  onSubmit,
  onPromptMode,
}: {
  sending: boolean
  steering: boolean
  canSend: boolean
  canSteer: boolean
  onSubmit: () => void
  onPromptMode: (mode: 'queue' | 'steer') => void
}) {
  const t = useTheme()
  // `@max-[360px]:gap-0 @max-[360px]:px-1.5`: the label goes (it stays for screen readers) and the clock, or the spinner while sending, stands in.
  const icon = !useFooterFit().model
  const text = sending ? 'Sending…' : steering ? 'Steer now' : 'Queue'
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
      <PickerChip
        bare
        testId="queue"
        chevron={false}
        disabled={!canSend}
        onClick={onSubmit}
        label={text}
        {...(icon ? (sending ? { lead: <Spinner size={12} color={t.text} /> } : { icon: 'clock' }) : {})}
      >
        {icon ? null : text}
      </PickerChip>
      {canSteer && (
        <PickerMenu
          testId="delivery"
          side="top"
          align="end"
          width={240}
          trigger={(open) => (
            <IconButton icon="chevronDown" label="Delivery" glyph={12} active={open} />
          )}
        >
          <PickerItem selected={!steering} id="queue" onSelect={() => onPromptMode('queue')} style={{ paddingTop: 6, paddingBottom: 6 }}>
            <MenuText description="Send when this work finishes">Queue</MenuText>
          </PickerItem>
          <PickerItem selected={steering} id="steer" onSelect={() => onPromptMode('steer')} style={{ paddingTop: 6, paddingBottom: 6 }}>
            <MenuText description="Send now, into this work">Steer</MenuText>
            <MenuTrail>{shortcutLabel('⌘+Enter')}</MenuTrail>
          </PickerItem>
        </PickerMenu>
      )}
    </div>
  )
}

/** Image tiles and file cards above the editor (`Composer.tsx:1143-1171`). */
/** What the tray shows: an attached file, or one on its way there (`upload`). It keeps its `id` as it arrives, so the tile stays put. */
type Tile = { id: string; name: string; media_type: string; path: string; attachment?: Attachment; upload?: Upload }

export function Attachments({ items, uploads = NO_UPLOADS, moving, onRemove, onCancel, onRetry, onPreviewClose, tileNodes }: { items: Attachment[]; uploads?: readonly Upload[]; moving?: ReadonlyMap<string, number>; onRemove: (a: Attachment) => void; onCancel?: (upload: Upload) => void; onRetry?: (upload: Upload) => void; onPreviewClose?: () => void; tileNodes?: Map<string, PublicInstance> }) {
  const t = useTheme()
  const g = useGlass()
  const renderer = useGpuixRequired()
  // A clicked image tile morphs into the shared preview out of the tile's rect (`motion/ImageMorph.tsx`); the tile hides while its
  // image is away.
  const tiles = useRef(new Map<string, PublicInstance>())
  const [expanded, setExpanded] = useState<{ id: string; from: MorphSource | null } | null>(null)
  const tileSource = (id: string): MorphSource | null => {
    const node = tiles.current.get(id)
    const box = node ? renderer.getElementBounds?.(node.id) : null
    // The image paints inside the tile's 1px border, cropped to fill it, with the inner radius.
    return box ? { rect: { x: box.x + 1, y: box.y + 1, width: box.width - 2, height: box.height - 2 }, radius: 11, fit: 'cover' } : null
  }
  const open = expanded ? items.find(a => a.id === expanded.id) : undefined
  // The previewed attachment left (a send cleared the tray, the draft switched): forget it, or its tile would stay hidden
  // and the preview reopen from a stale rect if the same attachment comes back.
  useEffect(() => { if (expanded && !open) setExpanded(null) }, [expanded, open])
  // GPUIX delivers a click to the × and to the tile under it, so a click on a tile's × never opens the preview. Decided by
  // where the click is, not by a flag from the press: a press on the × released elsewhere has no click to clear one, and
  // the flag swallowed the next click on that tile.
  const removes = useRef(new Map<string, PublicInstance>())
  const onRemoveButton = (id: string, e: { x?: number; y?: number }) => {
    const node = removes.current.get(id), box = node ? renderer.getElementBounds?.(node.id) : null
    return !!box && e.x !== undefined && e.y !== undefined && e.x >= box.x && e.x < box.x + box.width && e.y >= box.y && e.y < box.y + box.height
  }
  const openPreview = (id: string, from: MorphSource | null) => setExpanded({ id, from })
  const away = expanded?.from && PATCHED_NATIVE && !REDUCED_MOTION ? expanded.id : null
  const elevated = t.v('--color-background-elevated-secondary')
  const shown = useMemo<Tile[]>(() => [
    ...items.map((a) => ({ id: a.tile ?? a.id, name: a.name, media_type: a.media_type, path: a.path, attachment: a })),
    ...uploads.map((u) => ({ id: u.id, name: u.name, media_type: u.mediaType, path: u.path, upload: u })),
  ], [items, uploads])
  // Only the ✕ removal leaves with an exit; sending clears the tray at once.
  const removed = useRef(new Set<string>())
  const [entries, gone] = useLeavingList(shown, (id) => removed.current.delete(id))
  const remove = (tile: Tile) => { removed.current.add(tile.id); if (tile.attachment) onRemove(tile.attachment); else if (tile.upload) onCancel?.(tile.upload) }
  if (!entries.length) return null
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 6, marginLeft: -6, marginRight: -6, marginTop: -4, marginBottom: 8 }}>
      {entries.map(({ item: tile, leaving }) => {
        const { attachment: a, upload } = tile
        // Sent again to the machine the chat moved to, or on its way for the first time: dimmed until it is there.
        const going = a ? moving?.has(a.id) : !upload?.error
        const progress = a ? moving?.get(a.id) : upload?.progress
        const name = a?.label ?? `upload-${tile.name}`
        const removeLabel = upload && !upload.error ? `Cancel ${tile.name}` : `Remove ${tile.name}`
        return (
        // `t-pop` on each tile (`Composer.tsx:1147`); removing one shrinks and fades it out (the neighbours close up after).
        <Presence key={tile.id} show={!leaving} exit={{ to: { opacity: 0, scale: 0.85 }, duration: 0.15 }} onGone={() => gone(tile.id)} style={{ flexShrink: 0 }}>
        <Pop>
          {isShownImage(tile.media_type) && !upload?.error ? (
            <div
              ref={(node) => { if (!a) return; if (node) { tiles.current.set(a.id, node); tileNodes?.set(a.id, node) } else { tiles.current.delete(a.id); tileNodes?.delete(a.id) } }}
              testId={`attachment-${name}`}
              {...(a ? {
                role: 'button',
                tabIndex: 0,
                'aria-label': `Preview ${a.name}`,
                onClick: (e: { x?: number; y?: number }) => { if (!onRemoveButton(tile.id, e)) openPreview(a.id, tileSource(a.id)) },
                onKeyDown: (e: EventPayload) => { if (e.key === 'enter' || e.key === 'space') openPreview(a.id, null) },
              } : {})}
              style={{ position: 'relative', width: 64, height: 64, flexShrink: 0, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: elevated, overflow: 'hidden', ...(a ? { cursor: 'pointer' } : {}) }}
            >
              <img src={tile.path} objectFit="cover" style={{ width: 62, height: 62, borderRadius: 11, pointerEvents: 'none', opacity: a && away === a.id ? 0 : going ? 0.5 : 1 }} />
              {progress !== undefined ? (
                <div style={{ position: 'absolute', left: 6, bottom: 6, borderRadius: 2, backgroundColor: 'rgba(0, 0, 0, 0.55)' }}>
                  <MeterFill testId={`progress-${name}`} value={progress} length={50} thickness={4} radius={2} color="#ffffff" />
                </div>
              ) : a && (
                <div style={{ position: 'absolute', left: 4, bottom: 4, paddingLeft: 4, paddingRight: 4, borderRadius: 6, backgroundColor: 'rgba(0, 0, 0, 0.55)' }}>
                  <Label color="#ffffff" size={10} lineHeight={16} weight={500}>{`@${a.label}`}</Label>
                </div>
              )}
              <RemoveButton label={removeLabel} testId={`remove-attachment-${name}`} nodeRef={(node) => { if (node) removes.current.set(tile.id, node); else removes.current.delete(tile.id) }} onClick={() => remove(tile)} />
            </div>
          ) : (
            <div
              testId={`attachment-${name}`}
              style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                height: 56,
                width: 240,
                paddingTop: 8,
                paddingBottom: 8,
                paddingLeft: 8,
                paddingRight: 32,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: t.borderLight,
                backgroundColor: raisedFill(g, t.variant === 'dark' ? t.composer : '#ffffff'),
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 40, height: 40, flexShrink: 0, borderRadius: 8, backgroundColor: elevated, opacity: going ? 0.5 : 1 }}>
                <Icon {...(upload?.error ? { source: N.alert } : { name: 'file' })} size={16} color={upload?.error ? t.red : t.textSecondary} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2, minWidth: 0, flexGrow: 1 }}>
                <Label color={going ? t.textSecondary : t.text} size={13} weight={500} lineHeight={16} truncate>
                  {tile.name}
                </Label>
                {upload?.error ? (
                  <div style={{ display: 'flex' }}>
                    <div testId={`retry-${name}`} role="button" tabIndex={0} aria-label={`Try ${tile.name} again`} onClick={() => onRetry?.(upload)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onRetry?.(upload) }} style={{ display: 'flex', cursor: 'pointer', borderRadius: 4 }}>
                      <Label color={t.link} size={11} weight={500} lineHeight={14}>Try again</Label>
                    </div>
                  </div>
                ) : progress !== undefined ? (
                  <div style={{ display: 'flex', alignItems: 'center', height: 14 }}>
                    <div style={{ display: 'flex', borderRadius: 2, backgroundColor: ink(t, 0.12) }}>
                      <MeterFill testId={`progress-${name}`} value={progress} length={148} thickness={4} radius={2} color={t.switchOn} />
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: 6 }}>
                    {a && <Label color={t.textSecondary} size={11} weight={500} lineHeight={14}>{`@${a.label}`}</Label>}
                    <Label color={t.textSecondary} size={11} weight={500} lineHeight={14}>
                      {(tile.name.split('.').pop() ?? '').toUpperCase()}
                    </Label>
                  </div>
                )}
              </div>
              <RemoveButton label={removeLabel} testId={`remove-attachment-${name}`} onClick={() => remove(tile)} />
            </div>
          )}
        </Pop>
        </Presence>
        )
      })}
      {open && expanded && <ImageViewer key={open.id} testId="attachment-lightbox" src={open.path} label={open.name} from={expanded.from} source={() => tileSource(open.id)} onClose={() => { setExpanded(null); onPreviewClose?.() }} />}
    </div>
  )
}
const NO_UPLOADS: readonly Upload[] = []

/** A 20px ink disc with a 12px ×, top-right. */
function RemoveButton({ onClick, nodeRef, testId, label }: { onClick: () => void; label: string; nodeRef?: (node: PublicInstance | null) => void; testId?: string }) {
  const t = useTheme()
  return (
    <div
      ref={nodeRef}
      testId={testId}
      role="button"
      aria-label={label}
      onClick={onClick}
      style={{
        position: 'absolute',
        top: 4,
        right: 4,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 20,
        height: 20,
        borderRadius: 10,
        cursor: 'pointer',
        backgroundColor: ink(t, 0.8),
        hover: { backgroundColor: t.text },
      }}
    >
      <Icon source={G.x} size={12} color={t.surface} />
    </div>
  )
}
