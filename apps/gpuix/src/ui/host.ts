// `UiHost` for a block in a thread's reply: what `kybern.reply`, `kybern.open` and `kybern.copy` do in GPUIX, through
// the paths the app already has (the composer's send and queue, the tab openers, the clipboard helper).
import type { UiHost, UiHostAction, UiOpenTarget } from '../../../../packages/kybern-client/src/ui/contract.ts'
import type { ContentPart, Thread } from '../../../../packages/kybern-client/src/types.ts'
import { safeUiTarget } from '../../../../packages/kybern-client/src/ui/open.ts'
import { fixReplyParts, replyParts, type ReplySource } from '../../../../packages/kybern-client/src/userInput.ts'
import { sendToThread } from '../composer/store.ts'
import { goPage, openThread } from '../nav/history.ts'
import { openNote } from '../notes/store.ts'
import { openPullTab } from '../pulls/openTab.ts'
import { openTarget as openExternal, writeClipboardText } from '../platform/os.ts'
import { openThreadFile } from '../transcript/openFile.ts'
import { reportError } from '../transcript/store.ts'
import { getPaneState, getState, requireThreadClient, threadClientOrNull } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { openInSandbox } from '../sandboxes/links.ts'
import { openTask } from '../tasks/store.ts'

/** The thread a block is in, from the pane that shows it or the list. */
function threadOf(paneId: string, threadId: string | null): Thread | undefined {
  if (!threadId) return undefined
  const pane = getPaneState(paneId)
  return pane.open.thread?.id === threadId ? pane.open.thread : getState().threads.find(t => t.id === threadId)
}

/** Whether a message can be sent to the thread at all; the same threads whose page has a composer (`App.tsx`). */
export const takesMessages = (thread: Pick<Thread, 'status' | 'subagent' | 'inbound' | 'moved'> | null | undefined): boolean =>
  !!thread && thread.status !== 'archived' && !thread.subagent && !thread.inbound && !thread.moved

/** Running (or waiting on an approval): the reply waits in the queue like a message typed during the turn. */
function send(threadId: string, parts: ContentPart[], failed: string) {
  const status = getState().threads.find(t => t.id === threadId)?.status
  sendToThread(threadId, { parts }, status === 'running' || status === 'awaiting-approval' ? 'queue' : 'send').catch(e => reportError(failed, e))
}

/** What the thread's own machine supports: a daemon that cannot expand a reply chip gets the reply as text. */
const featuresFor = (threadId: string) => threadClientOrNull(threadId)?.info?.features ?? null

/** "Ask to fix" on a block that cannot run. */
export function askToFix(threadId: string, block: Parameters<typeof fixReplyParts>[0]) {
  send(threadId, fixReplyParts(block, { features: featuresFor(threadId) }), 'Unable to ask for a fix')
}

/** Opens in quick succession from one gesture (a slider dragged across its handler) count as one. */
const OPEN_GAP_MS = 250
let openedAt = 0

/** Open what a block names with the app's own openers: tabs beside the chat where there is one, pages otherwise. */
export function openUiTarget(paneId: string, threadId: string | null, requested: UiOpenTarget) {
  const target = safeUiTarget(requested)
  if (!target || Date.now() - openedAt < OPEN_GAP_MS) return
  openedAt = Date.now()
  switch (target.kind) {
    case 'file': {
      if (!threadId) return
      Promise.resolve().then(() => openThreadFile(paneId, requireThreadClient(threadId), threadId, target)).catch(e => reportError('Unable to open the file', e))
      return
    }
    case 'diff': {
      const range = target.base ? { base: target.base, head: target.head ?? 'HEAD' } : target.head ? { head: target.head } : undefined
      openTabFromPane(paneId, { kind: 'diff', ...(target.path ? { path: target.path } : {}), ...(range ? { range } : {}) })
      return
    }
    case 'commit': openTabFromPane(paneId, { kind: 'diff', range: { head: target.sha } }); return
    case 'task': if (!openTabFromPane(paneId, { kind: 'task', id: target.id })) { goPage('tasks'); openTask(target.id) } return
    case 'note': if (!openTabFromPane(paneId, { kind: 'note', id: target.id })) openNote(target.id); return
    case 'thread': openThread(target.id); return
    case 'pr': {
      const projectId = threadProject(paneId, threadId)
      if (projectId) openPullTab({ projectId, number: target.number })
      return
    }
    case 'url': if (!openInSandbox(threadId, target.url)) openExternal(target.url).catch(e => reportError('Unable to open link', e)); return
  }
}

/** The project of the thread a block is in. */
export const threadProject = (paneId: string, threadId: string | null): string | null => threadOf(paneId, threadId)?.project_id ?? null

/** `node`: the control that replied by itself (a `Choice` without a handler), so its block shows the answer there. */
export type UiAction = UiHostAction & { node?: string }

export function threadHost(options: { paneId: string; threadId: string; source: ReplySource; environment: UiHost['environment'] }): Omit<UiHost, 'act'> & { act(action: UiAction): void } {
  const { paneId, threadId, source } = options
  return {
    environment: options.environment,
    act(action) {
      if (action.kind === 'reply') {
        if (!takesMessages(threadOf(paneId, threadId))) return
        send(threadId, replyParts(action, { source: { ...source, ...(action.node ? { node: action.node } : {}) }, features: featuresFor(threadId) }), 'Unable to send your answer')
      } else if (action.kind === 'open') openUiTarget(paneId, threadId, action.target)
      else void writeClipboardText(action.text).catch(e => reportError('Unable to copy', e))
    },
  }
}
