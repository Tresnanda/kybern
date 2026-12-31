// The sandboxes themselves, for the Run on picker: read from each machine that has the project while a composer shows it, and read
// again when the machine says that they changed. The app's own threads don't show one where only agents work.
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { SANDBOXES_CHANGED_NOTIFICATION } from '../../../../packages/kybern-client/src/types.ts'
import { useLiveMachines } from '../machines/away.ts'
import { getClient, threadClientOrNull, useApp } from '../state.ts'
import type { AheadPlace } from './ahead.ts'
import { inOrder, readOne, type KeptSandbox } from './list.ts'
import type { SandboxHome } from './store.ts'

/** What it cost changes all the time, and the picker doesn't show it. */
export type ListedSandbox = Omit<KeptSandbox, 'cost'>

const HERE = ''
let state: Readonly<Record<string, readonly ListedSandbox[]>> = {}
const listeners = new Set<() => void>()
const put = (key: string, boxes: readonly ListedSandbox[]) => {
  if (JSON.stringify(state[key] ?? []) === JSON.stringify(boxes)) return
  state = { ...state, [key]: boxes }
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

function follow(home: SandboxHome): () => void {
  const client = home ? threadClientOrNull(null, home) : getClient()
  if (!client) return () => {}
  let stopped = false
  // Without an answer the picker still has the sandboxes that the app's threads are in.
  const read = inOrder(() => readOne({ client, ...(home ? { machineId: home } : {}) }).then((items) => {
    if (!stopped) put(home ?? HERE, items.map(({ cost: _cost, ...item }) => item))
  }, () => {}))
  const off = client.onNotification(SANDBOXES_CHANGED_NOTIFICATION, () => void read())
  void read()
  return () => { stopped = true; off() }
}

/** The project's own at `places`. */
export function useListed(places: readonly AheadPlace[]): readonly ListedSandbox[] {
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
  return useMemo(() => places.flatMap(({ home, projectId }) => (all[home ?? HERE] ?? []).filter((box) => box.project_id === projectId)), [places, all])
}
