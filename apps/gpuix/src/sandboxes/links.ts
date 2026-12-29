// A link in the conversation of a sandbox thread. `localhost` there is the sandbox: opened as it is written, the same address
// would be whatever this computer has on that port.
import { hostScope } from '../../../../packages/kybern-client/src/previewTarget.ts'
import { openPreview, showPreview } from '../preview/store.ts'
import { getState } from '../state.ts'

/** Shows a page the sandbox serves in the thread's Browser; `false` for any other link. */
export function openInSandbox(threadId: string | null, url: string): boolean {
  if (!threadId || !/^https?:/i.test(url) || !URL.canParse(url) || hostScope(new URL(url).hostname) !== 'loopback' || !getState().threads.some((thread) => thread.id === threadId && thread.sandbox)) return false
  showPreview(threadId)
  void openPreview(threadId, url)
  return true
}
