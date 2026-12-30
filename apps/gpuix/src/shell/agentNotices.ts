// Which thread events tell the person something, what a notice says and what it opens (`agentToasts.ts` wires it to the app).
//
// Every machine's events come through here, those of the daemon this window is at and those of the others, under one set of
// rules: top-level threads only, nothing for events that predate the window, one announcement per event, "Finished working" once
// per turn, nothing for a thread that is in front.
//
// A delegated agent's request is the exception to "top-level only". It is announced under the thread the agent works for, which
// is the thread it opens, with the agent's card up: nobody watches the agent's own thread.
import type { ApprovalRequest, MachineId, Problem, ProviderKind, Thread, ThreadEvent, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { describeTurnFailure } from '../../../../packages/kybern-client/src/problems.ts'
import { IdleCompactionTurns } from '../../../../packages/kybern-client/src/compaction.ts'
import { agentName } from '../requests/model.ts'
import type { MainThread } from '../requests/surfaced.ts'
import { createThreadNotices } from './threadNotices.ts'
import { questionLine, waitingLine } from './waitingLine.ts'

/** What a notice opens: the thread, with the card of the agent that asked up when it is an agent's. */
export interface NoticeTarget {
  threadId: ThreadId
  machineId?: MachineId
  agentId?: ThreadId
}

export interface Notice {
  id: string
  title: string
  body: string
  target: NoticeTarget
}

export interface NoticeDeps {
  /** Events from before this window opened are history. */
  startedAt: number
  /** The `notifications` setting. */
  enabled: () => boolean
  /** A thread in the lists; `machineId` absent for the daemon this window is at. */
  thread: (id: ThreadId, machineId?: MachineId) => Thread | undefined
  mainThread: (id: ThreadId, machineId?: MachineId) => MainThread | null | Promise<MainThread | null>
  /** The thread is on screen in some pane; `selected`: in the focused one. */
  onScreen: (id: ThreadId) => boolean
  selected: (id: ThreadId) => boolean
  windowVisible: () => boolean
  windowFocused: () => boolean
  toast: (notice: Notice, stays: boolean) => void
  dismissToast: (id: string) => void
  /** Post a system notification in `group`; true once it is up. `still` is asked again right before. */
  post: (notice: Notice, group: string, still: () => boolean) => Promise<boolean>
  dismissPost: (group: string) => void
  /** Whether a request still waits; undefined while its machine's list isn't known. */
  requestWaits: (id: string, machineId?: MachineId) => boolean | undefined
  /** Waiting toasts came up or are all gone. */
  waitingChanged?: (some: boolean) => void
}

/** What a notification says about a failed turn: its plain headline when the daemon named the cause ("Claude Code is signed out"), else the agent's own text. */
function failureLine(event: { error: string; problem?: Problem | null }, provider: ProviderKind, sandbox: boolean): string {
  return describeTurnFailure(event, { provider, ...(sandbox ? { sandbox } : {}) })?.title ?? `Failed: ${event.error}`
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

export function createAgentNotices(deps: NoticeDeps) {
  const announced = new Map<ThreadId, number>()
  const finished = new Map<ThreadId, string>()
  /** Waiting toasts on screen, by approval. `threads`: looking at one of them is seeing the card. */
  const waiting = new Map<string, { threads: ThreadId[]; group: ThreadId; machineId?: MachineId }>()
  /** What each thread's system notification announces, so an answered approval withdraws only its own. */
  const posts = createThreadNotices()
  /** Answered requests: one can be answered while its notice is still on the way. */
  const answered = new Set<string>()
  // Kybern's own compactions of idle threads: their notice row in the thread is all they say.
  const idleCompactions = new IdleCompactionTurns()
  const toastId = (approval: string) => `agent-input:${approval}`

  const drop = (approval: string) => {
    if (!waiting.delete(approval)) return
    deps.dismissToast(toastId(approval))
    if (!waiting.size) deps.waitingChanged?.(false)
  }
  const settled = (approval: string, threadId: ThreadId) => {
    answered.add(approval)
    if (answered.size > 256) answered.delete(answered.values().next().value!)
    drop(approval)
    // Answered anywhere, so the notification that asked is stale too.
    if (posts.resolved(threadId, approval)) deps.dismissPost(threadId)
  }

  function announce(event: ThreadEvent, machineId: MachineId | undefined, thread: Thread, agent: Thread | null) {
    const request: ApprovalRequest | null = event.kind === 'approval_requested' || event.kind === 'user_input_requested' ? event.approval : null
    if (request && answered.has(request.id)) return
    // On screen in any pane, not just the focused one: its own transcript already shows the result.
    const viewing = deps.onScreen(event.thread_id) || deps.onScreen(thread.id)
    if (viewing && deps.windowVisible() && deps.windowFocused()) return
    // A delegated agent speaks under its own name ("Parser audit is waiting for your answer").
    const speaker = agent ? agent.title || 'An agent' : capital(agentName(thread.provider.kind))
    const body = event.kind === 'turn_failed' ? failureLine(event, thread.provider.kind, !!thread.sandbox)
      : event.kind === 'approval_requested' ? waitingLine(event.approval, speaker)
      : event.kind === 'user_input_requested' ? questionLine(event.approval, speaker)
      : event.kind === 'account_wait_ended' ? event.text : 'Finished working'
    // The main thread can be on another machine than the agent it started.
    const home = agent ? (thread as MainThread['root']).machineId : machineId
    const target: NoticeTarget = { threadId: thread.id, ...(home ? { machineId: home } : {}), ...(agent ? { agentId: agent.id } : {}) }
    const title = thread.title || 'Thread'
    if (!deps.windowFocused()) {
      const still = () => deps.enabled() && !deps.windowFocused() && !(request && answered.has(request.id))
      void deps.post({ id: `agent:${event.thread_id}:${event.seq}`, title, body, target }, event.thread_id, still).then((posted) => {
        if (!posted) return
        posts.posted(event.thread_id, request?.id ?? null)
        // Answered while it went up.
        if (request && answered.has(request.id) && posts.resolved(event.thread_id, request.id)) deps.dismissPost(event.thread_id)
      })
    }
    // Visible but not focused: the system notification above says it, and a toast would only sit on the page being read.
    if (viewing && deps.windowVisible()) return
    if (!request) return deps.toast({ id: `agent:${event.thread_id}:${event.seq}`, title, body, target }, false)
    waiting.set(request.id, { threads: [thread.id, event.thread_id], group: event.thread_id, ...(machineId ? { machineId } : {}) })
    if (waiting.size === 1) deps.waitingChanged?.(true)
    deps.toast({ id: toastId(request.id), title, body, target }, true)
  }

  return {
    /** An event of a thread on `machineId`, or on the daemon this window is at. */
    event(event: ThreadEvent, machineId?: MachineId) {
      if (idleCompactions.silent(event)) return
      if (event.kind === 'approval_resolved') return settled(event.approval_id, event.thread_id)
      const request = event.kind === 'approval_requested' || event.kind === 'user_input_requested'
      const tells = request || event.kind === 'turn_failed' || (event.kind === 'turn_completed' && event.stop_reason === 'completed')
        // The limit reset and a waiting thread is going again: its own line says on which account.
        || (event.kind === 'account_wait_ended' && !event.cancelled)
      if (!tells || !deps.enabled()) return
      const own = deps.thread(event.thread_id, machineId)
      if (!own && !request) return
      // Replayed history updates the transcript without replaying old alerts.
      if (Date.parse(event.at) < deps.startedAt || event.seq <= (announced.get(event.thread_id) ?? 0)) return
      const tell = (thread: Thread, agent: Thread | null) => {
        announced.set(event.thread_id, Math.max(event.seq, announced.get(event.thread_id) ?? 0))
        if (event.kind === 'turn_completed' && event.turn_id) {
          if (finished.get(event.thread_id) === event.turn_id) return
          finished.set(event.thread_id, event.turn_id)
        }
        announce(event, machineId, thread, agent)
      }
      if (own) return tell(own, null)
      const found = deps.mainThread(event.thread_id, machineId)
      if (found instanceof Promise) void found.then((main) => { if (main) tell(main.root, main.agent) })
      else if (found) tell(found.root, found.agent)
    },
    /** The card is on screen now: the toast would only cover its buttons, and the notification has done its job. */
    clearViewed() {
      for (const [approval, at] of [...waiting]) {
        if (!at.threads.some(deps.selected)) continue
        drop(approval)
        if (posts.viewed(at.group)) deps.dismissPost(at.group)
      }
    },
    /** A machine's list was read again: a request answered while it was out of reach is not waiting any more. */
    clearAnswered() {
      for (const [approval, at] of [...waiting]) if (deps.requestWaits(approval, at.machineId) === false) settled(approval, at.group)
    },
  }
}
