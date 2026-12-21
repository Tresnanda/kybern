// `UiHost` for a block in a thread's reply: what `kybern.reply`, `kybern.open` and `kybern.copy` do in GPUIX, through
// the paths the app already has (the composer's send and queue, the tab openers, the clipboard helper).
import type { UiHost, UiHostAction, UiJson, UiOpenTarget } from '../../../../packages/kybern-client/src/ui/contract.ts'
import type { ContentPart, UserMessage } from '../../../../packages/kybern-client/src/types.ts'
import { sendToThread } from '../composer/store.ts'
import { goPage, openThread } from '../nav/history.ts'
import { openNote } from '../notes/store.ts'
import { openPullTab } from '../pulls/openTab.ts'
import { openTarget as openExternal, writeClipboardText } from '../platform/os.ts'
import { reportError } from '../transcript/store.ts'
import { getPaneState, getState } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { openTask } from '../tasks/store.ts'

/**
 * The message a reply sends. The reader sees `label` (else `text`); the agent also gets the value, as JSON after the
 * label. Until the daemon has a part that shows a label and expands to data in the provider's copy only (as
 * `kybern://anchor/…` chips do), the value travels as a second, plainly framed text part.
 */
export function replyMessage(action: Extract<UiHostAction, { kind: 'reply' }>): UserMessage {
  const shown = (action.label ?? action.text).trim() || action.text
  const parts: ContentPart[] = [{ type: 'text', text: shown }]
  if (action.label && action.text.trim() && action.text.trim() !== shown) parts[0] = { type: 'text', text: `${shown}\n\n${action.text}` }
  if (action.value !== undefined && !(typeof action.value === 'string' && action.value === shown)) parts.push({ type: 'text', text: `\n\n${valueBlock(action.value)}` })
  return { parts }
}
const valueBlock = (value: UiJson) => '```json\n' + JSON.stringify(value, null, 1).slice(0, 8192) + '\n```'

/** Running (or waiting on an approval): the reply waits in the queue like a message typed during the turn. */
function delivery(threadId: string): 'send' | 'queue' {
  const thread = getState().threads.find(t => t.id === threadId)
  return thread?.status === 'running' || thread?.status === 'awaiting-approval' ? 'queue' : 'send'
}

/** Open what a block names with the app's own openers: tabs beside the chat where there is one, pages otherwise. */
export function openUiTarget(paneId: string, threadId: string | null, target: UiOpenTarget) {
  switch (target.kind) {
    case 'file': openTabFromPane(paneId, { kind: 'file', path: target.path, root: 'thread', ...(target.line ? { line: target.line } : {}) }); return
    case 'diff': openTabFromPane(paneId, target.path ? { kind: 'diff', path: target.path } : { kind: 'diff' }); return
    case 'task': if (!openTabFromPane(paneId, { kind: 'task', id: target.id })) { goPage('tasks'); openTask(target.id) } return
    case 'note': if (!openTabFromPane(paneId, { kind: 'note', id: target.id })) openNote(target.id); return
    case 'thread': openThread(target.id); return
    case 'pr': {
      const projectId = threadProject(paneId, threadId)
      if (projectId) openPullTab({ projectId, number: target.number })
      return
    }
    case 'commit': void writeClipboardText(target.sha).catch(e => reportError('Unable to copy the commit', e)); return
    case 'url': if (/^https?:\/\//.test(target.url)) openExternal(target.url).catch(e => reportError('Unable to open link', e)); return
  }
}

/** The project of the thread a block is in. */
export function threadProject(paneId: string, threadId: string | null): string | null {
  if (!threadId) return null
  const pane = getPaneState(paneId)
  const thread = pane.open.thread?.id === threadId ? pane.open.thread : getState().threads.find(t => t.id === threadId)
  return thread?.project_id ?? null
}

export function threadHost(options: { paneId: string; threadId: string; environment: UiHost['environment'] }): UiHost {
  return {
    environment: options.environment,
    act(action) {
      if (action.kind === 'reply') {
        sendToThread(options.threadId, replyMessage(action), delivery(options.threadId)).catch(e => reportError('Unable to send your answer', e))
      } else if (action.kind === 'open') openUiTarget(options.paneId, options.threadId, action.target)
      else void writeClipboardText(action.text).catch(e => reportError('Unable to copy', e))
    },
  }
}
