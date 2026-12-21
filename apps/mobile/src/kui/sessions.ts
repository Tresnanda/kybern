// The bounded cache that keeps block sessions warm: keyed by `<message id>:<fence index>`, so a block scrolled out of
// the list and back, or moved from the live row to the settled answer, keeps its state (a slider the reader moved, a
// chosen tab). Mounted blocks are held; past `KEPT` the least recently used unheld sessions are disposed, which frees
// their realms on the native side.
import type { UiBlockSession } from "../../../../packages/kybern-client/src/ui/contract.ts";

const KEPT = 32;
const sessions = new Map<string, { session: UiBlockSession; holds: number }>();

export function acquireUiSession(key: string, create: () => UiBlockSession): UiBlockSession {
  let entry = sessions.get(key);
  if (entry) sessions.delete(key);
  else entry = { session: create(), holds: 0 };
  entry.holds++;
  sessions.set(key, entry);
  trim();
  return entry.session;
}

export function releaseUiSession(key: string, session: UiBlockSession) {
  const entry = sessions.get(key);
  if (!entry || entry.session !== session) return;
  entry.holds = Math.max(0, entry.holds - 1);
  trim();
}

function trim() {
  if (sessions.size <= KEPT) return;
  for (const [key, entry] of sessions) {
    if (sessions.size <= KEPT) break;
    if (entry.holds > 0) continue;
    sessions.delete(key);
    entry.session.dispose();
  }
}

export const uiSessionCount = () => sessions.size;
