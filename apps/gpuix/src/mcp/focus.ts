// "Open Settings" on a gateway problem: Settings → Tools lands on Your servers, and the named server's row is lit once.
import { useSyncExternalStore } from 'react'

let focused: string | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** The server a link asked Settings → Tools to show, until its row has shown it. */
export const useFocusedServer = () => useSyncExternalStore(subscribe, () => focused)

/** Its row lit up: forget it, so reopening Settings doesn't light it again. */
export function clearFocusedServer() {
  if (focused === null) return
  focused = null
  for (const listener of listeners) listener()
}

export function openToolsSettings(server?: string) {
  focused = server ?? null
  for (const listener of listeners) listener()
  void import('../settings/SettingsScreen.tsx').then(({ openSettings }) => openSettings({ tab: 'integrations', section: 'mcp-servers' })).catch(() => {})
}
