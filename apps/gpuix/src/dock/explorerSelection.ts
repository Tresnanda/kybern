import path from 'node:path'
import { useSyncExternalStore } from 'react'
import { machineHub } from '../machines/index.ts'
import { getState, machineOfThreadId, ownProjectId } from '../state.ts'
import { getNav } from '../nav/store.ts'
import { toast } from '../shell/toasts.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { chooseTab, setDock } from './store.ts'
export interface ExplorerContext { environmentId: string; revision: number; threadId: string; projectId: string; cwd: string; projectRoot: string }
export interface ExplorerSelection extends ExplorerContext { path: string; ancestors: string[] }
/** Windows and macOS file systems ignore case, so a link's `Docs/A.pdf` is the listing's `docs/a.pdf`. A Windows-style path folds on any client. */
export const foldsCase = (root: string) => /^[a-z]:[\\/]/i.test(root) || process.platform === 'win32' || process.platform === 'darwin'
/** files.list/read are rooted at the project (the Explorer has no worktree root), so a worktree's file is never mapped onto a
 * same-named project file. The request also expires on workspace changes. */
export function explorerSelection(context: ExplorerContext, absolute: string): ExplorerSelection | null {
  const paths = /^[a-z]:[\\/]/i.test(context.projectRoot) ? path.win32 : path.posix
  const fold = (value: string) => foldsCase(context.projectRoot) ? value.toLowerCase() : value
  const relative = paths.relative(fold(context.projectRoot), fold(absolute))
  if (!relative || paths.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${paths.sep}`)) return null
  // The folded path only decided what is inside; the names come from the original, so the case people wrote survives.
  const count = relative.split(paths.sep).length, parts = paths.normalize(absolute).split(paths.sep).filter(Boolean).slice(-count)
  const ancestors = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
  return { ...context, path: parts.join('/'), ancestors }
}
export function sameExplorerContext(a: ExplorerContext, b: ExplorerContext) { return a.environmentId === b.environmentId && a.revision === b.revision && a.threadId === b.threadId && a.projectId === b.projectId && a.cwd === b.cwd && a.projectRoot === b.projectRoot }
let pending: ExplorerSelection | null = null
const listeners = new Set<() => void>(), emit = () => listeners.forEach(l => l())
function contextFor(threadId: string, projectId: string): ExplorerContext | null {
  // The same places `fileThread` looks: the list, the open thread and a subagent's child thread.
  const state = getState(), found = state.threads.find(t => t.id === threadId) ?? (state.open.thread?.id === threadId ? state.open.thread : undefined) ?? getNav().children[threadId]
  const thread = found?.project_id === projectId ? found : undefined, project = state.projects.find(p => p.id === projectId), environment = activeEnvironment()
  const machine = machineOfThreadId(threadId) ?? machineHub().localMachineId
  const instance = thread && machineHub().view().projects.flatMap(p => p.instances).find(p => p.machineId === machine && p.project.id === ownProjectId(thread))
  return thread && project ? { environmentId: environment.id, revision: environment.revision, threadId, projectId, cwd: thread.cwd, projectRoot: instance?.project.path ?? project.path } : null
}
export function canShowFileInExplorer(threadId: string, projectId: string, absolute: string) { const context = contextFor(threadId, projectId); return !!context && !!explorerSelection(context, absolute) }
export function showFileInExplorer(threadId: string, projectId: string, absolute: string) {
  const context = contextFor(threadId, projectId)
  if (!context) { toast('Open the conversation again, then try Show in Kybern Explorer.'); return }
  pending = explorerSelection(context, absolute)
  if (!pending) { toast('Kybern Explorer shows the project’s own files, and this file isn’t one of them. Use Show in Explorer instead.'); return }
  chooseTab(threadId, 'explorer'); setDock(threadId, { open: true }); emit()
}
export function takeExplorerSelection(threadId: string, projectId: string) {
  const request = pending
  // Another visible/frozen pane must not consume the intended Explorer's request.
  if (!request || request.threadId !== threadId || request.projectId !== projectId) return null
  const context = contextFor(threadId, projectId)
  pending = null; emit()
  return request && context && sameExplorerContext(request, context) ? request : null
}
export function useExplorerSelection() { return useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l) } }, () => pending) }
