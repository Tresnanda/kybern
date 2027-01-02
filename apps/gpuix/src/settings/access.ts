// What may connect to the daemon the app is at (`access.tokens.list`), and whether phones reach it over Tailscale. There is no
// notification for either, so they are read again while a page or a sheet shows them, as the pairing dialog always did.
import { useEffect } from 'react'
import { asError } from '../../../../packages/kybern-client/src/problem.ts'
import type { Exposure, TokenInfo } from '../../../../packages/kybern-client/src/types.ts'
import { createStore } from '../onboarding/store.ts'
import { describe } from '../problems/describe.ts'
import { getClient, requireClient } from '../state.ts'

interface Access {
  tokens: TokenInfo[]
  /** Reading failed in a way the person can do something about. */
  error: Error | null
  /** `null` on a daemon that has no such switch. */
  exposure: Exposure | null
}
const store = createStore<Access>({ tokens: [], error: null, exposure: null })
const POLL_MS = 5000
let owner: unknown

export async function refreshAccess(): Promise<void> {
  const client = getClient()
  if (client !== owner) { owner = client; store.reset({ tokens: [], error: null, exposure: null }) }
  if (!client || client.status !== 'open') return
  try {
    const { tokens } = await client.call('access.tokens.list', {})
    if (getClient() === client && JSON.stringify(tokens) !== JSON.stringify(store.get().tokens)) store.set({ tokens })
    store.set({ error: null })
  } catch (error) {
    // This app may not manage another computer's access: then there is nothing to show, and nothing wrong.
    if (getClient() === client) store.set({ error: ['permission', 'update_needed', 'offline'].includes(describe(error, { action: 'list your phones' }).kind) ? null : asError(error) })
  }
}
export async function refreshExposure(): Promise<void> {
  const client = getClient()
  if (!client || client.status !== 'open') return
  try { const exposure = await client.call('access.exposure.get', {}); if (getClient() === client) store.set({ exposure }) } catch { /* An older daemon has no such switch. */ }
}

export function useAccess(): Access {
  useEffect(() => {
    void refreshAccess()
    void refreshExposure()
    const timer = setInterval(() => void refreshAccess(), POLL_MS)
    return () => clearInterval(timer)
  }, [])
  return store.use((s) => s)
}

export async function setExposure(tailscale: boolean): Promise<Exposure> {
  const exposure = await requireClient().call('access.exposure.set', { tailscale })
  store.set({ exposure })
  return exposure
}
/** Revoke those of `ids` that still give access. */
export async function revokeLeft(ids: readonly string[]): Promise<void> {
  await refreshAccess()
  await revokeAccess(store.get().tokens.filter((token) => !token.revoked && ids.includes(token.id)).map((token) => token.id))
}
export async function revokeAccess(ids: readonly string[]): Promise<void> {
  const client = requireClient()
  for (const token_id of ids) await client.call('access.tokens.revoke', { token_id })
  await refreshAccess()
}
