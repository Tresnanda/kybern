import { useEffect, useRef, useState } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { Methods } from '../../../../packages/kybern-client/src/types.ts'
import type { KybernClient } from '../../../../packages/kybern-client/src/client.ts'
import type { MachineId } from '../../../../packages/kybern-client/src/types.ts'
import { useMachineLive } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { getClient, useApp } from '../state.ts'

/**
 * Reads only while this section is mounted, and re-reads on reconnection. No idle polling. A re-read of the same query
 * (`refresh`, a reconnection) keeps what is on screen until the answer arrives, so rows don't blank and the page doesn't
 * move under the pointer; a different query starts empty. `machineId` asks another machine's daemon instead of this window's,
 * again when it comes back.
 */
export function useResource<M extends keyof Methods>(method: M, params: Methods[M][0], enabled = true, machineId?: MachineId) {
  const connection = useApp((s) => s.status)
  const reachable = useMachineLive(machineId)
  const [state, setState] = useState<{ data: Methods[M][1] | null; error: Error | null; loading: boolean }>({ data: null, error: null, loading: true })
  const [generation, setGeneration] = useState(0)
  const key = JSON.stringify(params)
  const query = `${machineId ?? ''}:${method}:${key}`
  const shown = useRef(query)
  useEffect(() => {
    if (connection !== 'open' || !enabled || !reachable) return
    let client: KybernClient | null
    try { client = machineId ? machineHub().clientFor(machineId) : getClient() } catch (error) { setState({ data: null, error: asError(error), loading: false }); return }
    if (!client) return
    let live = true
    const same = shown.current === query
    shown.current = query
    setState((current) => same ? { ...current, loading: true } : { data: null, error: null, loading: true })
    void client.call(method, JSON.parse(key)).then((data) => { if (live) setState({ data, error: null, loading: false }) }, (error) => { if (live) setState((current) => ({ data: same ? current.data : null, error: asError(error), loading: false })) })
    return () => { live = false }
  }, [method, key, enabled, generation, connection, machineId, reachable])
  return { ...state, refresh: () => setGeneration((v) => v + 1) }
}
