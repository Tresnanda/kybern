// The files behind a block's pictures: read through the thread's machine (or, for an address the block may load, from the web) a
// few at a time, kept as files on disk, never as bytes in memory. What a picture's header says about its size is what it is laid
// out by, so a gallery waits a moment for all of them and takes its shape once, not once a picture.
import { useEffect, useMemo, useReducer, useState } from 'react'
import { imageSource } from '../../../../../packages/kybern-client/src/responseImages.ts'
import type { UiPicture, UiPictureSize } from '../../../../../packages/kybern-client/src/ui/gallery.ts'
import { useEnvironment } from '../../shell/environment.ts'
import { imageFailure, loadThreadImage } from '../../transcript/ThreadImage.tsx'
import { imageSize } from '../../transcript/images.tsx'
import { storeImageBytes } from '../../transcript/imageFiles.ts'
import { usePictureAccess } from '../remoteImage.tsx'
import { useUi } from './context.tsx'

export type PictureState =
  | { kind: 'loading' }
  | { kind: 'ready'; file: string; size: UiPictureSize | null }
  /** Another host's, not loaded until the reader asks. */
  | { kind: 'ask'; host: string }
  | { kind: 'failed'; reason: string; retry: boolean }

const LOADING: PictureState = { kind: 'loading' }
const LOADS = 4, KEPT = 512
/** An agent may write a picture moments before the reply that shows it: asked for once more. */
const AGAIN_MS = 1500
/** How long a gallery holds its first shape for pictures still on their way. */
const HOLD_MS = 700
const MAX_BYTES = 50 * 1024 * 1024

const known = new Map<string, PictureState>()
function remember(key: string, state: PictureState) {
  known.delete(key)
  known.set(key, state)
  while (known.size > KEPT) known.delete(known.keys().next().value!)
}

let running = 0
const queue: (() => void)[] = []
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= LOADS) await new Promise<void>(resolve => queue.push(resolve))
  running++
  try { return await work() } finally { running--; queue.shift()?.() }
}

async function remotePicture(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), credentials: 'omit' })
  if (!response.ok) throw imageFailure(response.status)
  const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!/^image\/(png|jpe?g|gif|webp|avif)$/.test(media)) throw imageFailure(415)
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw imageFailure(413)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > MAX_BYTES) throw imageFailure(413)
  return storeImageBytes(bytes, media)
}

/** Why a picture is not there, in the few words its place has room for. */
const SHORT: Record<number, string> = { 401: 'No access to this machine', 403: 'No access to this machine', 404: 'File not found', 413: 'Larger than 50 MB', 415: 'Not a picture' }

/** Each picture's file and size, in order, and what asks for one again. `settled`: every size that will come is here. */
export function usePictures(pictures: readonly UiPicture[]): { states: PictureState[]; settled: boolean; retry: (index: number) => void } {
  const { threadId, picture: fixture } = useUi()
  const { access, allow } = usePictureAccess()
  const { revision } = useEnvironment()
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const keyOf = (src: string) => `${revision}:${threadId ?? ''}:${src}`
  const states = pictures.map(({ src }): PictureState => {
    const asked = access(src)
    if (asked.kind === 'ask') return asked
    if (asked.kind === 'refused') return { kind: 'failed', reason: 'This source can’t be shown', retry: false }
    return known.get(keyOf(src)) ?? LOADING
  })
  const wanted = pictures.filter((_, i) => states[i] === LOADING).map(p => p.src)
  const list = [...new Set(wanted)].join('\n')
  useEffect(() => {
    if (!list) return
    const abort = new AbortController()
    for (const src of list.split('\n')) {
      const key = keyOf(src)
      const load = async () => {
        if (abort.signal.aborted || known.has(key)) return
        const place = fixture?.(src)
        const file = place ?? (imageSource(src)?.kind === 'remote' ? await remotePicture(src, abort.signal) : threadId ? (await loadThreadImage(threadId, src, abort.signal)).source : null)
        if (!file) throw imageFailure(404)
        remember(key, { kind: 'ready', file, size: imageSize(file) })
      }
      const fail = (error: unknown) => {
        const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 0
        remember(key, { kind: 'failed', reason: SHORT[status] ?? 'Couldn’t load', retry: status !== 413 && status !== 415 })
      }
      const maybe = (error: unknown) => {
        const status = (error as { status?: number })?.status
        if (abort.signal.aborted || !threadId || (status !== 404 && status)) throw error
        return new Promise(resolve => setTimeout(resolve, AGAIN_MS)).then(() => inTurn(load))
      }
      void inTurn(load).catch(maybe).catch(error => { if (!abort.signal.aborted) fail(error) }).finally(() => { if (!abort.signal.aborted) redraw() })
    }
    return () => abort.abort()
  }, [list, threadId, revision, fixture])
  return {
    states,
    settled: !wanted.length,
    retry: index => {
      const src = pictures[index]?.src
      if (src === undefined) return
      if (states[index]?.kind === 'ask') allow(src)
      else { known.delete(keyOf(src)); redraw() }
    },
  }
}

/** The sizes to lay out by: what was known at first, then everything at once when all are here (or have taken too long). */
export function useSizes(pictures: readonly UiPicture[], states: readonly PictureState[], settled: boolean): { sizes: (UiPictureSize | undefined)[]; open: boolean } {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (settled || late) return
    const timer = setTimeout(() => setLate(true), HOLD_MS)
    return () => clearTimeout(timer)
  }, [settled, late])
  const now = pictures.map((picture, i) => { const state = states[i]; return (state?.kind === 'ready' ? state.size : null) ?? picture.size })
  const sign = now.map(size => (size ? `${size.width}x${size.height}` : '')).join()
  const open = settled || late
  const given = pictures.map(picture => (picture.size ? `${picture.size.width}x${picture.size.height}` : '')).join()
  // Pictures that arrive while others are awaited change nothing yet; a picture the agent adds does.
  const shown = open ? sign : given
  return useMemo(() => ({ open, sizes: shown.split(',').slice(0, pictures.length).map(text => { const [width, height] = text.split('x').map(Number); return width && height ? { width, height } : undefined }) }), [shown, open, pictures.length])
}
