// A listed HTTP server's own icon (`mcp.icon`): the daemon looks it up and rasterises it, so the app never contacts the
// server or decodes its SVG. Asked once per server, address, sign-in and appearance while the app runs; the daemon keeps
// its own cache on disk.
import { useEffect, useState } from 'react'
import type { McpIconResult } from '../../../../packages/kybern-client/src/types.ts'
import { useImageFiles } from '../transcript/imageFiles.ts'
import { useMachineLive } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { getClient, useApp } from '../state.ts'
import { useToolsMachine } from './machine.ts'

/** `undefined`: the call failed (asked again on the next mount); null: the server shows none. */
const asked = new Map<string, Promise<McpIconResult | null | undefined>>()
const known = new Map<string, McpIconResult | null>()

export interface ServerIcon {
  /** A file the native `<img>` paints. */
  file: string
  ink: McpIconResult['ink']
}

/** `ask`: whether the daemon should be asked (an HTTP server in the list). */
export function useServerIcon(name: string, address: string | null, signedIn: boolean, appearance: 'light' | 'dark', ask: boolean): ServerIcon | null {
  // Settings → Tools may be showing another machine's list: its daemon finds the icon.
  const elsewhere = useToolsMachine()
  const live = useMachineLive(elsewhere)
  const here = useApp((s) => (s.status === 'open' ? getClient()?.info?.machine_id ?? 'here' : null))
  const machine = elsewhere ? (live ? elsewhere : null) : here
  const key = machine && ask && address ? `${machine}\u0000${name}\u0000${address}\u0000${signedIn}\u0000${appearance}` : ''
  const [result, setResult] = useState<McpIconResult | null>(() => known.get(key) ?? null)
  useEffect(() => {
    if (!key) { setResult(null); return }
    if (known.has(key)) { setResult(known.get(key) ?? null); return }
    let pending = asked.get(key)
    if (!pending) {
      let client
      try { client = elsewhere ? machineHub().clientFor(elsewhere) : getClient() } catch { client = null }
      pending = client ? client.call('mcp.icon', { name, theme: appearance }).then((value) => value, () => undefined) : Promise.resolve(undefined)
      asked.set(key, pending)
      void pending.then((value) => { if (value === undefined) asked.delete(key); else known.set(key, value) })
    }
    let live = true
    void pending.then((value) => { if (live) setResult(value ?? null) })
    return () => { live = false }
  }, [key])
  const files = useImageFiles(result?.icon ?? null, 64, 64)
  return result?.icon && files ? { file: files.inline, ink: result.ink } : null
}
