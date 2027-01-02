// Settings → Machines, the last row: what few people ever change about how their computers find each other. Nothing here is needed to
// add or to reach one.
import type { DoctorReport } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogHeader, ErrorText } from '../kit/Dialog.tsx'
import { SheetRows } from '../kit/SheetRows.tsx'
import { Switch } from '../kit/Switch.tsx'
import { openIntro, tailscaleNote } from '../machines/intro.ts'
import { doctor, setFollowUpdates, setNetworkEnabled, useNetwork } from '../machines/network.ts'
import { TAILSCALE_DOWNLOAD } from '../machines/NetworkIntro.tsx'
import { Dialog } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { revokeAccess, setExposure, useAccess } from './access.ts'
import { Row, useSettingsModal } from './controls.tsx'
import { S } from './glyphs.ts'
import { doctorRows, doctorSummary } from './machinesModel.ts'
import { closeMachinesSheet } from './machinesSheet.ts'
import type { OtherAccess } from './phonesModel.ts'
import { updateSettings, useSettings } from './store.ts'
import { RowDetail, RowTitle } from './type.tsx'

export function NetworkSheet({ several, names, others }: { several: boolean; names: ReadonlyMap<string, string>; others: OtherAccess[] }) {
  useSettingsModal(true)
  const net = useNetwork()
  const { settings } = useSettings()
  const { exposure } = useAccess()
  const { status } = net
  const on = !!status?.enabled
  const note = tailscaleNote(status?.tailscale)
  const turn = (enabled: boolean) => void setNetworkEnabled(enabled).then(() => { if (enabled) { closeMachinesSheet(); openIntro('on') } }, (error) => toastProblem(error, { action: `turn ${enabled ? 'on' : 'off'} Tailscale` }))
  const expose = (next: boolean) => void setExposure(next).catch((error) => toastProblem(error, { action: 'change how phones connect' }))
  return <Dialog onClose={closeMachinesSheet} width={480} testId="network-sheet">
    <DialogHeader title="Network" onClose={closeMachinesSheet} />
    <DialogBody scroll>
      {net.error && <ErrorText>{net.error}</ErrorText>}
      <SheetRows>
        {status && <Row key="tailscale" title="Join computers over Tailscale" description={note === 'missing' ? 'Tailscale isn’t installed on this computer.' : note === 'stopped' ? 'Tailscale isn’t running on this computer.' : on ? undefined : 'Threads and files can then move between them.'}>
          {note === 'missing' && <Button testId="machines-tailscale" size="sm" iconAfter={S.externalLink} onClick={() => openUrl(TAILSCALE_DOWNLOAD)}>Get Tailscale</Button>}
          {(note !== 'missing' || on) && <Switch aria-label="Join computers over Tailscale" testId="machines-enabled" checked={on} disabled={net.busy === 'enabled'} onCheckedChange={turn} />}
        </Row>}
        {exposure && (exposure.tailscale || exposure.tailscale_ip) && <Row key="phones" title="Let phones connect over Tailscale"><Switch aria-label="Let phones connect over Tailscale" testId="machines-exposure" checked={exposure.tailscale} onCheckedChange={expose} /></Row>}
        {on && several && <Row key="follow" title="Keep all computers on the same version" description="Each updates once it is idle."><Switch aria-label="Keep all computers on the same version" testId="machines-follow-updates" checked={!!status!.follow_updates} disabled={net.busy === 'follow'} onCheckedChange={(enabled) => void setFollowUpdates(enabled).catch((error) => toastProblem(error, { action: 'change that' }))} /></Row>}
        {on && several && settings?.network && <Row key="remember" title="Remember threads of offline computers"><Switch aria-label="Remember threads of offline computers" testId="machines-keep-network-data" checked={settings.network.keep_network_data !== false} onCheckedChange={(enabled) => void updateSettings({ network: { ...settings.network!, keep_network_data: enabled } })} /></Row>}
        {on && <Row key="check" title="Check the connection"><Button testId="machines-doctor" size="sm" busy={net.busy === 'doctor'} onClick={() => void doctor().catch((error) => { toastProblem(error, { action: 'check the connection' }) })}>Check</Button></Row>}
        {on && net.doctor && <DoctorResults key="results" report={net.doctor} names={names} />}
      </SheetRows>
      <SheetRows label="Also has access">
        {others.map((item) => <Row key={item.id} title={item.name} description={item.status}><Button testId={`access-remove-${item.id}`} size="sm" label={`Remove ${item.name}`} onClick={() => void revokeAccess([item.id]).catch((error) => toastProblem(error, { action: 'remove that access' }))}>Remove</Button></Row>)}
      </SheetRows>
    </DialogBody>
  </Dialog>
}

/** What the check found: failures first, each with what to do next. It stays until the next check. */
function DoctorResults({ report, names }: { report: DoctorReport; names: ReadonlyMap<string, string> }) {
  const rows = doctorRows(report, names)
  return <div testId="machines-doctor-results" style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 14 }}>
    <RowTitle>{doctorSummary(report)}</RowTitle>
    {rows.map((row) => <div key={row.id} testId={`doctor-${row.id}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 20 }}><StatusDot tone={row.tone} /></div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexGrow: 1, flexShrink: 1 }}>
        <RowTitle>{row.title}</RowTitle>
        {row.next && <RowDetail>{row.next}</RowDetail>}
      </div>
    </div>)}
  </div>
}
