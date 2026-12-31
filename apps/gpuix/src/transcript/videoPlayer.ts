// Playing a video in the app: one at a time, whichever reply it is in, so two never talk over each other. The system's own
// player does the work (`webHost.createVideo`: `native/video.m`, `native/webview-win/src/video.rs`); this holds what it says, and the ticket
// and address it reads from. `VideoSurface` draws its frames. Where the app has no such player (Linux, WebM on a Mac) a video opens in the system's.
import { useSyncExternalStore } from 'react'
import type { DaemonPage } from '../../../../packages/kybern-client/src/client.ts'
import { webHost, type WebEvent } from '../native/webview.ts'
import { requireThreadClient } from '../state.ts'

export type VideoTarget = { key: string; threadId: string; path: string; mime: string }
export type PlayerView = {
  key: string
  /** What the player is called (`webHost.createVideo`), once it exists. */
  id: string | null
  state: 'opening' | 'playing' | 'paused' | 'waiting' | 'ended' | 'failed'
  time: number
  duration: number
  muted: boolean
  /** Its picture has been on screen: the thumbnail is no longer what the reader sees. */
  started: boolean
  error: unknown
}
/** What plays: the native host, or a check's stand-in. */
export type VideoEngine = Pick<typeof webHost, 'videoTypes' | 'createVideo' | 'playVideo' | 'pauseVideo' | 'muteVideo' | 'seekVideo' | 'destroy' | 'subscribe'>
let engine: VideoEngine = webHost
export function setVideoEngine(next: VideoEngine) { engine = next }

/** Whether this computer plays such a video in the app. */
export const playsVideo = (mime: string) => engine.videoTypes.includes(mime)

let current: { view: PlayerView; target: VideoTarget; close(): void } | null = null
let muted = false
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
function change(next: Partial<PlayerView>) {
  if (!current) return
  current.view = { ...current.view, ...next }
  for (const listener of listeners) listener()
}

/** A new time is worth drawing when the shown second changes or the bar moves by about a pixel. */
export function timeShows(before: PlayerView, time: number, duration: number): boolean {
  return Math.floor(before.time) !== Math.floor(time) || Math.abs(before.time - time) >= Math.max(0.1, duration / 400)
}

/** This video's player, null while it isn't the one that is open. */
export function useVideoPlayer(key: string): PlayerView | null {
  return useSyncExternalStore(subscribe, () => current?.view.key === key ? current.view : null)
}

/** Opens a video and plays it; the one before it closes. */
export function openVideo(target: VideoTarget) {
  closeVideo()
  let alive = true, id = '', ticket = '', page: DaemonPage | null = null, stop = () => {}
  const client = (() => { try { return requireThreadClient(target.threadId) } catch (error) { return error as Error } })()
  current = {
    target, view: { key: target.key, id: null, state: 'opening', time: 0, duration: 0, muted, started: false, error: null },
    close() {
      alive = false
      stop()
      if (id) engine.destroy(id)
      page?.close()
      if (ticket && !(client instanceof Error)) void client.call('previews.close', { ticket }).catch(() => {})
    },
  }
  change({})
  if (client instanceof Error) { change({ state: 'failed', error: client }); return }
  void (async () => {
    const result = await client.call('threads.videos.get', { thread_id: target.threadId, path: target.path, play: true })
    if (!result.ticket) throw Error('The video has no address.')
    ticket = result.ticket
    if (!alive) { void client.call('previews.close', { ticket }).catch(() => {}); return }
    const opened = await client.openPage(`/video/${encodeURIComponent(ticket)}/media`)
    if (!alive) { opened.close(); return }
    page = opened
    id = `video:${ticket}`
    let generation = 0
    stop = engine.subscribe(event => { if (event.id === id && (event.generation === undefined || event.generation === generation)) hear(event) })
    generation = engine.createVideo(id, opened.url, result.mime)
    change({ id })
    if (muted) engine.muteVideo(id, true)
    engine.playVideo(id)
  })().catch(error => { if (alive) change({ state: 'failed', error }) })
}

function hear(event: WebEvent) {
  const view = current?.view
  if (!view) return
  if (event.type === 'failed') { change({ state: 'failed', error: event.message }); return }
  if (event.type !== 'video' || !event.state) return
  const time = event.time ?? view.time, duration = event.duration || view.duration
  const state = event.state === 'waiting' && !view.started ? 'opening' : event.state
  const started = view.started || (event.state === 'playing' && !!event.width && time > 0)
  if (state === view.state && started === view.started && duration === view.duration && !timeShows(view, time, duration)) return
  change({ state, started, time, duration, ...(state === 'failed' ? { error: event.message } : {}) })
}

export function closeVideo(key?: string) {
  if (!current || (key !== undefined && current.view.key !== key)) return
  const closing = current
  current = null
  closing.close()
  for (const listener of listeners) listener()
}
/** Over, or so close that the player hasn't said so yet: the button starts it again. */
export const atEnd = (view: PlayerView) => view.state === 'ended' || (view.duration > 0 && view.time >= view.duration - 0.05)
export function toggleVideo() {
  const view = current?.view
  if (!view) return
  if (view.state === 'failed') { openVideo(current!.target); return }
  if (!view.id) return
  if (atEnd(view)) { seekVideo(0, true); engine.playVideo(view.id) }
  else if (view.state === 'playing' || view.state === 'waiting') engine.pauseVideo(view.id)
  else engine.playVideo(view.id)
}
export function pauseVideo() { if (current?.view.id) engine.pauseVideo(current.view.id) }
export function muteVideo() {
  if (!current) return
  muted = !current.view.muted
  if (current.view.id) engine.muteVideo(current.view.id, muted)
  change({ muted })
}
let sought = 0
/** `exact` when let go; a drag asks at most twelve times a second. */
export function seekVideo(time: number, exact: boolean) {
  const view = current?.view
  if (!view?.id || !view.duration) return
  const to = Math.min(view.duration, Math.max(0, time)), now = Date.now()
  if (exact || now - sought > 80) { sought = now; engine.seekVideo(view.id, to, exact) }
  change({ time: to, ...(view.state === 'ended' ? { state: 'paused' as const } : {}) })
}

/** 0:07, 12:40, 1:02:09. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds)), pad = (n: number) => String(n).padStart(2, '0')
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`
}
