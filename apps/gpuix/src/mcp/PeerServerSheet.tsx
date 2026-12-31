// A server another machine shares, opened from "From your other machines" in Settings → Tools (design D5–D9). Read only: that machine runs
// it and keeps its sign-ins and values, so it is changed there. The sheet says where it runs and how it is, which accounts it has, and
// what to do when it can't be used (wake the machine, or sign in on it).
import type { McpPeerServerEntry } from '../../../../packages/kybern-client/src/types.ts'
import { DialogHeader, DialogBody, DialogFooter, Field, Hint } from '../kit/Dialog.tsx'
import { Avatar } from '../kit/Avatar.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { Dialog } from '../nav/overlay.tsx'
import { useSettingsModal } from '../settings/controls.tsx'
import { Label, useTheme } from '../ui.tsx'
import { peerLine, peerTransport } from './choices.ts'
import { ServerTile } from './ServerTile.tsx'
import { RowDetail } from '../settings/type.tsx'

/** What the reader can do about it, in one sentence. */
function nextStep(peer: McpPeerServerEntry): string {
  const machine = peer.machine_name
  if (!peer.online) return `Wake ${machine} to use it. Agents carry on without it meanwhile.`
  if (peer.server.status === 'needs_sign_in') return `Sign in to it in Kybern on ${machine}, in Settings → Tools.`
  if (peer.also_local) return `This machine has its own ${peer.server.name}, which agents get unless a project or thread picks ${machine}.`
  return `${machine} runs it and keeps its sign-ins, so change it there.`
}

export function PeerServerSheet({ peer, onClose }: { peer: McpPeerServerEntry; onClose: () => void }) {
  const t = useTheme()
  const c = useControls()
  useSettingsModal(true)
  const { server } = peer
  const warn = peer.online && server.status === 'needs_sign_in'
  const accounts = server.accounts ?? []
  return <Dialog onClose={onClose} width={480} testId="mcp-peer-sheet">
    <DialogHeader title={server.name} onClose={onClose} />
    <DialogBody footer>
      <div testId="mcp-peer-status" style={{ display: 'flex', alignItems: 'center', gap: 12, paddingTop: 10, paddingBottom: 10, paddingLeft: 10, paddingRight: 12, borderRadius: 14, backgroundColor: c.chip.bg }}>
        <ServerTile name={server.name} transport={peerTransport(server.transport)} />
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Label color={warn ? t.warning : t.text} size={14} lineHeight={20} weight={500} truncate>{peerLine(peer)}</Label>
          {server.transport === 'stdio' && <RowDetail truncate>{server.process === 'per_session' ? 'One per session' : 'Shared'}</RowDetail>}
        </div>
      </div>
      {accounts.length > 0 && <Field label="Accounts">
        <div testId="mcp-peer-accounts" style={{ display: 'flex', flexDirection: 'column', paddingTop: 4, paddingBottom: 4, borderRadius: 14, backgroundColor: c.chip.bg }}>
          {accounts.map((label, index) => <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 40, paddingLeft: 12, paddingRight: 12, ...(index ? { borderTopWidth: 1, borderColor: t.border } : {}) }}>
            <Avatar login={label} size={24} />
            <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{label}</Label>
          </div>)}
        </div>
      </Field>}
      <Hint>{nextStep(peer)}</Hint>
    </DialogBody>
    <DialogFooter>
      <Button size="lg" variant="primary" testId="mcp-peer-done" onClick={onClose}>Done</Button>
    </DialogFooter>
  </Dialog>
}
