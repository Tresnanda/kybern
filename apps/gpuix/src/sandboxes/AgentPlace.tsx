// Where a delegated agent worked, in the lines about it: "Implementation · Opus 5 · ⛵ Boat · 1 conflict". The service's logo
// stands before its name, which together say "a sandbox at Boat"; every other place is only words.
import { workspaceLabel } from '../../../../packages/kybern-client/src/delegations.ts'
import { sandboxServiceName } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { DelegationWorkspace, ThreadId, ThreadSandbox } from '../../../../packages/kybern-client/src/types.ts'
import { useNav } from '../nav/store.ts'
import { useApp } from '../state.ts'
import { Para, TEXT } from '../transcript/kit.tsx'
import { Label } from '../ui.tsx'
import { ServiceTile } from './ServiceTile.tsx'

/** The sandbox a child thread is in, once the window knows the thread. Its result says only that it was in one. */
export function useAgentSandbox(threadId: ThreadId): ThreadSandbox | null {
  const child = useNav((s) => s.children[threadId]?.sandbox)
  const listed = useApp((s) => s.threads.find((thread) => thread.id === threadId)?.sandbox)
  return child ?? listed ?? null
}

/** A finished agent's facts with its workspace among them. */
export function PlaceLine({ threadId, workspace, worktree, before = [], after = [], color, size, tile = 14 }: { threadId: ThreadId; workspace: DelegationWorkspace; /** The words for a worktree. */ worktree: string; before?: readonly string[]; after?: readonly string[]; color: string; size: number; tile?: number }) {
  const found = useAgentSandbox(threadId)
  const sandbox = workspace === 'sandbox' ? found : null
  const place = workspace === 'worktree' ? worktree : sandbox ? sandboxServiceName(sandbox.service) : workspace === 'sandbox' ? workspaceLabel({ workspace }) : 'Shared workspace'
  if (!sandbox) return <Para color={color} size={size}>{[...before, place, ...after].join(' · ')}</Para>
  const text = (value: string, shrink: number) => <Label color={color} size={size} lineHeight={TEXT.lineHeight} truncate style={{ flexShrink: shrink, minWidth: 0 }}>{value}</Label>
  return <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
    {before.length > 0 && text(`${before.join(' · ')} ·`, 1)}
    <ServiceTile service={sandbox.service} size={tile} />
    {text([place, ...after].join(' · '), before.length ? 0 : 1)}
  </div>
}
