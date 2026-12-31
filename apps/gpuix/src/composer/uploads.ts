import { useSyncExternalStore } from 'react'
import type { MachineId, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { ConnectionClosedError } from '../../../../packages/kybern-client/src/client.ts'
import { OfflineError } from '../../../../packages/kybern-client/src/machineClient.ts'
import { problemLine } from '../problems/describe.ts'
import { bytesSource, CannotAttach, fileName, openSource, type UploadSource } from './uploadSource.ts'

/** Where a draft's files go: the machine that owns its thread, or the one a new chat will run on. */
export interface UploadTarget { threadId?: ThreadId; machineId?: MachineId; machine?: string }
export interface UploadedFile { id: string; name: string; media_type: string; size: number }

/** A file on its way into a draft. */
export interface Upload {
  id: string
  name: string
  mediaType: string
  /** What the tile shows and a repeat is told by: the file's path, or a pasted image's data URI. */
  path: string
  hash?: string
  /** 0 to 1, set once it has taken long enough to be worth showing. */
  progress?: number
  /** It stopped, and this says why; it stays so it can be tried again. */
  error?: string
  /** It stopped because its machine is away: it goes by itself once the machine is back. */
  waits?: boolean
}
export type Landed = UploadedFile & Pick<Upload, 'path' | 'hash'> & { tile: string; machine: string }

export interface UploadDeps {
  send: (source: UploadSource, target: UploadTarget, options: { signal: AbortSignal; onProgress: (sent: number) => void }) => Promise<UploadedFile>
  /** The file is on the machine. The draft may not be on screen: its thread was left while the file was going. */
  land: (key: string, file: Landed) => void
  /** A file that can't be attached at all; it leaves no tile. */
  refuse: (key: string, message: string) => void
}

/** An upload that takes longer than this shows how far it is; a quick one would only flash. */
const SHOW_AFTER_MS = 300
const TICK_MS = 100

/**
 * The files each draft is sending, kept outside the composer: a big one goes on while another thread is read. One at a time per
 * drop, so attachments keep the order they were dropped in.
 */
export function createUploads(deps: UploadDeps) {
  const lists = new Map<string, readonly Upload[]>()
  const running = new Map<string, AbortController>()
  const listeners = new Set<() => void>()
  const NONE: readonly Upload[] = []
  const of = (key: string) => lists.get(key) ?? NONE
  const put = (key: string, list: readonly Upload[]) => {
    if (list.length) lists.set(key, list)
    else lists.delete(key)
    for (const listener of listeners) listener()
  }
  const change = (key: string, id: string, next: Partial<Upload>) => put(key, of(key).map((u) => (u.id === id ? { ...u, ...next } : u)))
  const remove = (key: string, id: string) => put(key, of(key).filter((u) => u.id !== id))

  const run = async (key: string, upload: Upload, target: UploadTarget, open: () => Promise<UploadSource>) => {
    // Cancelled while it waited for the files before it.
    if (!of(key).some((u) => u.id === upload.id)) return
    const abort = new AbortController()
    running.set(upload.id, abort)
    const started = performance.now()
    let shown = 0
    try {
      const source = await open()
      const slow = setTimeout(() => change(key, upload.id, { progress: shown }), SHOW_AFTER_MS)
      let last = 0
      try {
        const file = await deps.send(source, target, {
          signal: abort.signal,
          onProgress: (sent) => {
            shown = source.size ? sent / source.size : 1
            const now = performance.now()
            if (now - started < SHOW_AFTER_MS || now - last < TICK_MS) return
            last = now
            change(key, upload.id, { progress: shown })
          },
        })
        if (abort.signal.aborted) return
        remove(key, upload.id)
        deps.land(key, { ...file, path: upload.path, tile: upload.id, machine: target.machineId ?? '', ...(upload.hash ? { hash: upload.hash } : {}) })
      } finally { clearTimeout(slow) }
    } catch (error) {
      if (abort.signal.aborted) return
      if (error instanceof CannotAttach) { remove(key, upload.id); deps.refuse(key, error.reason) }
      else change(key, upload.id, { error: uploadFailure(error, upload.name, target.machine), waits: isAway(error), progress: undefined })
    } finally { running.delete(upload.id) }
  }

  const opener = (upload: Upload) => () => openSource(upload.path, upload.path.startsWith('data:') ? upload.name : undefined, upload.mediaType)
  return {
    of,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async addFiles(key: string, paths: readonly string[], target: UploadTarget) {
      const added = paths.map((path): Upload => ({ id: crypto.randomUUID(), name: fileName(path), path, mediaType: Bun.file(path).type || 'application/octet-stream' }))
      put(key, [...of(key), ...added])
      for (const upload of added) await run(key, upload, target, opener(upload))
    },
    async addImage(key: string, image: { name: string; mediaType: string; data: Uint8Array; hash: string }, target: UploadTarget) {
      const path = `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      const upload: Upload = { id: crypto.randomUUID(), name: image.name, path, mediaType: image.mediaType, hash: image.hash }
      put(key, [...of(key), upload])
      await run(key, upload, target, async () => bytesSource(image.name, image.mediaType, image.data))
    },
    retry(key: string, id: string, target: UploadTarget) {
      const upload = of(key).find((u) => u.id === id && u.error)
      if (!upload) return
      change(key, id, { error: undefined, waits: undefined })
      void run(key, upload, target, opener(upload))
    },
    /** The machine is back: what waited for it goes, in the order it was dropped. */
    async resume(key: string, target: UploadTarget) {
      const waiting = of(key).filter((u) => u.waits)
      for (const upload of waiting) change(key, upload.id, { error: undefined, waits: undefined })
      for (const upload of waiting) await run(key, upload, target, opener(upload))
    },
    cancel(key: string, id: string) {
      running.get(id)?.abort()
      remove(key, id)
    },
    /** The draft goes on under another key, on another machine: what was on its way starts again there. */
    move(from: string, to: string, target: UploadTarget) {
      const list = of(from)
      if (!list.length) return
      for (const upload of list) this.cancel(from, upload.id)
      const again = list.map((upload): Upload => ({ ...upload, id: crypto.randomUUID(), progress: undefined, error: undefined, waits: undefined }))
      put(to, [...of(to), ...again])
      void (async () => { for (const upload of again) await run(to, upload, target, opener(upload)) })()
    },
  }
}

const UNREACHED = new Set(['ECONNREFUSED', 'ConnectionRefused', 'ConnectionClosed', 'ECONNRESET', 'FailedToOpenSocket', 'ENOTFOUND', 'ETIMEDOUT', 'Timeout'])
/** The request got no answer: the machine, or the way to it, is gone. */
const isAway = (error: unknown) => error instanceof ConnectionClosedError || error instanceof TypeError || (error instanceof Error && UNREACHED.has((error as { code?: string }).code ?? ''))

/** Why a file didn't arrive and what to do, in one line. */
export function uploadFailure(error: unknown, name: string, machine?: string): string {
  if (error instanceof CannotAttach) return error.reason
  const context = { action: `attach ${name}`, ...(machine ? { machine } : {}) }
  return problemLine(isAway(error) ? new OfflineError('', false, `${machine ?? 'This machine'} is offline.`) : error, context)
}

export function useUploads(uploads: ReturnType<typeof createUploads>, key: string): readonly Upload[] {
  return useSyncExternalStore(uploads.subscribe, () => uploads.of(key))
}
