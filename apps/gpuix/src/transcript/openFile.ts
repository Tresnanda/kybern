// Opening a file an agent named (a chat link, a Kybern UI block): the daemon says where the path is; one outside the
// workspace opens only with the reader's permission (`outsideFile.ts`); what the app cannot show goes to the system.
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { allowOutsideFile } from './outsideFile.ts'
import { actOnThreadFile } from './threadFiles.ts'
import { resolveWorkspaceFile } from './fileLinks.ts'

/** Opens `file` as a tab of the pane's thread. The path it resolved to when no tab could show it, else null. */
export async function openThreadFile(paneId: string, client: KybernClient, threadId: ThreadId, file: { path: string; line?: number }): Promise<string | null> {
  // The path as the workspace spells it (an agent writes from its shell's folder); one the daemon cannot place opens as written,
  // and the tab says why.
  let path = await resolveWorkspaceFile(client, threadId, file.path)
  if (!path) {
    // Outside the workspace: it opens read-only once the daemon (and, on this machine, the user) allows it.
    const outside = await allowOutsideFile(client, threadId, file.path)
    if (outside === 'cancelled') return null
    path = outside ?? file.path
  }
  if (/\.(?:pdf|mp4|mov|mkv|webm|avi|zip|docx?|xlsx?|pptx?)$/i.test(path)) { void actOnThreadFile(threadId, path, 'open'); return null }
  const header = await client.call('threads.files.read', { thread_id: threadId, path, max_bytes: 512 })
  if (header.binary) { void actOnThreadFile(threadId, path, 'open'); return null }
  return openTabFromPane(paneId, { kind: 'file', path, root: 'thread', ...(file.line ? { line: file.line } : {}) }) ? null : path
}
