// Where a block's session comes from (the runtime, `engine/`), and the bounded cache that keeps sessions warm.
import type { UiBlockSession, UiHost } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { createUiBlockSession } from '../../../../packages/kybern-client/src/ui/session.ts'
import { onFrame } from '../native/frame.ts'
import { isWindowVisible } from '../native/visibility.ts'
import { gpuixUiSandbox, sucraseCompiler, warmUiEngine } from './engine/index.ts'

interface DrawTracker {
  views: number
  drawnRev: number
  pending: { rev: number; done: () => void } | null
}
const trackers = new WeakMap<UiBlockSession, DrawTracker>()

export function createUiSession(host: UiHost): UiBlockSession {
  warmUiEngine()
  const tracker: DrawTracker = { views: 0, drawnRev: 0, pending: null }
  const session = createUiBlockSession({
    compiler: sucraseCompiler,
    sandbox: gpuixUiSandbox(),
    host,
    onPublish(rev, done) {
      if (tracker.views === 0 || !isWindowVisible() || tracker.drawnRev >= rev) {
        done()
        return
      }
      tracker.pending = { rev, done }
    },
  })
  trackers.set(session, tracker)
  return session
}

/** Tracks mounted `UiBlockView`s for a session so an unmounted session never stalls waiting for a draw. */
export function attachUiView(session: UiBlockSession): () => void {
  const tracker = trackers.get(session)
  if (!tracker) return () => {}
  tracker.views++
  return () => {
    tracker.views = Math.max(0, tracker.views - 1)
    if (tracker.views === 0 && tracker.pending) {
      const { done } = tracker.pending
      tracker.pending = null
      done()
    }
  }
}

/** Reports that `revision` has been committed by React and waits for the next native frame to confirm it drew. */
export function reportUiDraw(session: UiBlockSession, revision: number): () => void {
  const tracker = trackers.get(session)
  if (!tracker) return () => {}
  if (!tracker.pending) {
    if (revision > tracker.drawnRev) tracker.drawnRev = revision
    return () => {}
  }
  const flush = () => {
    if (revision > tracker.drawnRev) tracker.drawnRev = revision
    if (tracker.pending && tracker.pending.rev <= tracker.drawnRev) {
      const { done } = tracker.pending
      tracker.pending = null
      done()
    }
  }
  if (!isWindowVisible()) {
    flush()
    return () => {}
  }
  let settled = false
  let ticks = 0
  const t0 = performance.now()
  const stop = onFrame(() => {
    if (settled) return
    ticks++
    // A first frame tick arriving within one vsync period can fire before the native thread finishes painting
    // the batch we just submitted; wait one more frame so the draw itself is included in the back-pressure trip.
    if (ticks === 1 && performance.now() - t0 < 18) return
    settled = true
    stop()
    flush()
  })
  return () => {
    if (settled) return
    settled = true
    stop()
  }
}

/**
 * Sessions by block (`<message id>:<fence index>`), so a block scrolled out of the virtual list, culled by the reply,
 * or moved from the live row to the settled answer keeps its state. Mounted blocks are held; past `KEPT` the least
 * recently used unheld sessions are disposed.
 */
const KEPT = 48
const sessions = new Map<string, { session: UiBlockSession; holds: number }>()

export function acquireUiSession(key: string, create: () => UiBlockSession): UiBlockSession {
  let entry = sessions.get(key)
  if (entry) sessions.delete(key)
  else entry = { session: create(), holds: 0 }
  entry.holds++
  sessions.set(key, entry)
  trim()
  return entry.session
}

/** The session of a block that ran lately, for reading what it shows. Never creates one. */
export const warmUiSession = (key: string): UiBlockSession | null => sessions.get(key)?.session ?? null

export function releaseUiSession(key: string, session: UiBlockSession) {
  const entry = sessions.get(key)
  if (!entry || entry.session !== session) return
  entry.holds = Math.max(0, entry.holds - 1)
  trim()
}

function trim() {
  if (sessions.size <= KEPT) return
  for (const [key, entry] of sessions) {
    if (sessions.size <= KEPT) break
    if (entry.holds > 0) continue
    sessions.delete(key)
    entry.session.dispose()
  }
}

export const uiSessionCount = () => sessions.size
