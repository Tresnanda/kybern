import { sandboxLabel, threadFolder } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { getNav } from '../nav/store.ts'
import { imageSource, videoReference } from '../../../../packages/kybern-client/src/responseImages.ts'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { mkdir, readFile, rename, writeFile, access, open, unlink } from 'node:fs/promises'
import { getState, machineOfThreadId, requireThreadClient, ownProjectId } from '../state.ts'
import { machineHub } from '../machines/index.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { downloadsDir, openTarget, revealPath } from '../platform/os.ts'
import { toast } from '../shell/toasts.tsx'
import { toastProblem } from '../problems/toast.ts'
import { canShowFileInExplorer, showFileInExplorer } from '../dock/explorerSelection.ts'

const referencePath = (file: string) => file.startsWith('file://') ? (imageSource(file)?.value ?? file).replace(/^\/([a-z]:[\\/])/i, '$1') : file
const fileThread = (id: string) => getState().threads.find(th => th.id === id) ?? (getState().open.thread?.id === id ? getState().open.thread : undefined) ?? getNav().children[id]

export const threadFilesAreLocal = (id: string) => activeEnvironment().local && !machineOfThreadId(id) && !fileThread(id)?.sandbox
export const inSandbox = (id: string) => !!fileThread(id)?.sandbox
export function absoluteThreadFile(id: string, file: string, root: 'thread' | 'project' = 'thread'): string | null {
  file = referencePath(file)
  if (threadFilesAreLocal(id) && file.startsWith('~/')) file = path.join(homedir(), file.slice(2))
  const thread = fileThread(id)
  let cwd = thread ? threadFolder(thread) : undefined
  if (root === 'project' && thread && !thread.sandbox) {
    const hub = machineHub(), machine = machineOfThreadId(id) ?? hub.localMachineId
    cwd = hub.view().projects.flatMap(p => p.instances).find(p => p.machineId === machine && p.project.id === ownProjectId(thread))?.project.path
      ?? getState().projects.find(p => p.id === thread.project_id)?.path ?? cwd
  }
  const p = /^[a-z]:[\\/]/i.test(cwd ?? file) ? path.win32 : path.posix
  return p.isAbsolute(file) ? file : cwd ? p.resolve(cwd, file) : null
}
/** Whether Kybern Explorer can show this file: it is one of the project's own files. Menus disable the item otherwise. */
export function canShowThreadFile(id: string, file: string) {
  const thread = fileThread(id), absolute = absoluteThreadFile(id, file)
  return !!thread && !!absolute && canShowFileInExplorer(id, thread.project_id, absolute)
}
export function showThreadFile(id: string, file: string) {
  const thread = fileThread(id)
  const absolute = absoluteThreadFile(id, file)
  if (thread && absolute) showFileInExplorer(id, thread.project_id, absolute)
  else toast('Open the conversation again, then try Show in Kybern Explorer.')
}
const pending = new Map<string, Promise<string>>()
/** A file of a thread on another machine. A reply may show a video from outside the thread's folder, which the file route
 *  refuses: that one comes from the address it plays from. */
async function fetchThreadFile(id: string, file: string, headers: Record<string, string>): Promise<Response> {
  const client = requireThreadClient(id)
  const response = await client.fetch(`/threads/${encodeURIComponent(id)}/file?path=${encodeURIComponent(file)}`, { headers })
  if (response.ok || response.status === 304 || videoReference(file)?.kind !== 'local') return response
  const video = await client.call('threads.videos.get', { thread_id: id, path: file, play: true }).catch(() => null)
  return video?.ticket ? client.fetch(`/video/${encodeURIComponent(video.ticket)}/media`) : response
}
async function downloadFile(id: string, file: string): Promise<string> {
  const machine = machineOfThreadId(id), hub = machineHub()
  // Kept under where it came from: the sandbox it was made in, never the machine that keeps the thread.
  const sandbox = fileThread(id)?.sandbox
  const name = sandbox ? sandboxLabel(sandbox) : machine ? hub.set.displayName(machine) : activeEnvironment().name
  const safe = (part: string) => part.replace(/[\\/]/g, '_').replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '_').replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i, '_$1')
  const parts = file.replace(/\\/g, '/').split('/').filter(part => part && part !== '.' && part !== '..').map(safe)
  const target = path.join(downloadsDir(), 'Kybern', safe(name), ...parts)
  await mkdir(path.dirname(target), { recursive: true })
  let etag: string | undefined
  const identity = `${machine}:${id}:${file}`
  try { await access(target); const saved = JSON.parse(await readFile(target + '.kybern-etag', 'utf8')); if (saved.identity === identity) etag = saved.etag } catch {}
  const response = await fetchThreadFile(id, file, etag ? { 'If-None-Match': etag } : {})
  if (response.status === 304) return target
  if (sandbox && response.status === 503) throw Error('The sandbox is asleep or can’t be reached. Reply in the thread to wake it, then retry.')
  if (!response.ok || !response.body) throw Error('Unable to download the file. Check that the machine is connected and the file is allowed, then retry.')
  const notice = `download:${id}:${file}`
  const total = Number(response.headers.get('content-length'))
  const partial = `${target}.${randomUUID()}.kybern-part`
  const output = await open(partial, 'wx')
  const reader = response.body.getReader()
  let bytes = 0, last = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      await output.writeFile(next.value); bytes += next.value.length
      if (Date.now() - last > 250 && bytes > 1024 * 1024) { last = Date.now(); toast(`Downloading ${path.basename(target)}…${total ? ` ${Math.round(bytes / total * 100)}%` : ''}`, { id: notice, duration: Infinity }) }
    }
    await output.close()
    await rename(partial, target)
    await writeFile(target + '.kybern-etag', JSON.stringify({ identity, etag: response.headers.get('etag') ?? '' }))
    toast.dismiss(notice)
    toast(`Downloaded a copy from ${name}. Changes stay on this computer.`)
    return target
  } finally { await output.close().catch(() => {}); reader.releaseLock(); toast.dismiss(notice); await unlink(partial).catch(() => {}) }
}
export async function actOnThreadFile(id: string, file: string, action: 'open' | 'reveal') {
  try {
    file = referencePath(file)
    let target = absoluteThreadFile(id, file)
    if (!threadFilesAreLocal(id)) {
      const key = `${machineOfThreadId(id)}:${id}:${file}`
      let request = pending.get(key)
      if (!request) { request = downloadFile(id, file); pending.set(key, request); void request.finally(() => pending.delete(key)).catch(() => {}) }
      target = await request
    }
    if (!target) throw Error('Open the conversation again, then retry.')
    if (action === 'open') await openTarget(target)
    else {
      try { await access(target) } catch (error) {
        if (threadFilesAreLocal(id) && (error as NodeJS.ErrnoException).code === 'ENOENT') { await openTarget(path.dirname(target)); return }
        throw error
      }
      await revealPath(target)
    }
  } catch (error) { toastProblem(error, { action: action === 'open' ? 'open the file' : 'show the file' }) }
}
