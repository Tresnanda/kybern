// Whose card it is, when the main thread shows a delegated agent's request: the agent's mark and title above the card, a
// link to its thread. Approving a command for the wrong agent is dangerous, so it is always there, and it is all there is.
import { createContext, useContext } from 'react'
import type { MachineId, Thread, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { openThread } from '../nav/history.ts'
import { T } from '../transcript/glyphs.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'

export type RequestOwner = Thread & { machineId?: MachineId }

/** Set around a card shown away from its own thread: it reads its agent from here, and the thread whose composer hands it keys. */
export const RequestOwnerScope = createContext<{ owner: RequestOwner; requestId: string; shownIn: ThreadId } | null>(null)
export const useRequestOwner = () => useContext(RequestOwnerScope)?.owner ?? null

export function OwnerLine({ owner, machineId }: { owner: RequestOwner; machineId?: MachineId }) {
  const t = useTheme()
  const title = owner.title || 'Untitled agent'
  const open = () => openThread(owner.id, machineId ?? owner.machineId)
  return <div style={{ display: 'flex', paddingLeft: 16, paddingRight: 16, paddingTop: 11, marginBottom: -6 }}>
    <div
      testId="request-owner" role="link" tabIndex={0} aria-label={`Open ${title}`}
      onClick={open} onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') open() }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexShrink: 1, height: 20, paddingLeft: 4, paddingRight: 4, marginLeft: -4, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}
    >
      <ProviderMark kind={owner.provider?.kind ?? ''} size={12} />
      <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} truncate>{title}</Label>
      <Icon source={T.chevronRight} size={11} color={t.textTertiary} style={{ flexShrink: 0 }} />
    </div>
  </div>
}
