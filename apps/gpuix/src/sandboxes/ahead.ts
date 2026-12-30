// The sandboxes that were made for a project before a thread needed them (`sandboxes.create`), for the Run on picker: read from
// each machine that has the project while a composer shows it, and kept as the machine tells of changes.
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { SANDBOX_AHEAD_CHANGED_NOTIFICATION, SANDBOX_AHEAD_FEATURE, type ProjectId, type SandboxAhead } from '../../../../packages/kybern-client/src/types.ts'
import { useLiveMachines } from '../machines/away.ts'
import { getClient, threadClientOrNull, useApp } from '../state.ts'
import type { SandboxHome } from './store.ts'

const HERE = ''
let state: Readonly<Record<string, readonly SandboxAhead[]>> = {}
const listeners = new Set<() => void>()
const put = (key: string, boxes: readonly SandboxAhead[]) => { state = { ...state, [key]: boxes }; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** The list after `one` changed: its place stays, and a new one comes first, as it is the one a thread joins. */
export function withChanged(boxes: readonly SandboxAhead[], one: SandboxAhead): SandboxAhead[] {
  if (one.stage === 'deleted') return boxes.filter((box) => box.box_id !== one.box_id)
  return boxes.some((box) => box.box_id === one.box_id) ? boxes.map((box) => (box.box_id === one.box_id ? one : box)) : [one, ...boxes]
}

function follow(home: SandboxHome): () => void {
  const client = home ? threadClientOrNull(null, home) : getClient()
  if (!client?.info?.features?.includes(SANDBOX_AHEAD_FEATURE)) return () => {}
  const key = home ?? HERE
  let stopped = false
  const off = client.onNotification(SANDBOX_AHEAD_CHANGED_NOTIFICATION, (params) => put(key, withChanged(state[key] ?? [], params as SandboxAhead)))
  // Without an answer the picker still offers a new sandbox, and the daemon takes the one that was made.
  void client.call('sandboxes.ahead', {}).then(({ sandboxes }) => { if (!stopped) put(key, sandboxes) }, () => {})
  return () => { stopped = true; off() }
}

export interface AheadPlace { home: SandboxHome; /** That machine's own id of the project. */ projectId: ProjectId }

/** The project's own at `places`, the one a new thread joins first. */
export function useAhead(places: readonly AheadPlace[]): readonly { box: SandboxAhead; home: SandboxHome }[] {
  const homes = places.map((place) => place.home ?? HERE).join(' ')
  const live = useLiveMachines()
  const open = useApp((s) => s.status === 'open')
  useEffect(() => {
    if (!open || !places.length) return
    const stops = homes.split(' ').map((home) => follow(home || undefined))
    return () => { for (const stop of stops) stop() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homes, places.length, live, open])
  const all = useSyncExternalStore(subscribe, () => state)
  return useMemo(() => places.flatMap(({ home, projectId }) => (all[home ?? HERE] ?? []).filter((box) => box.project_id === projectId).map((box) => ({ box, home }))), [places, all])
}
