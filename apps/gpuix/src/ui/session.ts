// Where a block's session comes from (the runtime, `engine/`), and the bounded cache that keeps sessions warm.
import type { UiBlockSession, UiHost } from '../../../../packages/kybern-client/src/ui/contract.ts'
import { createGpuixUiSession } from './engine/index.ts'

export function createUiSession(host: UiHost): UiBlockSession {
  return createGpuixUiSession(host)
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
