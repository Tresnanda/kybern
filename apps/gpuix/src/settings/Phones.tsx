// Settings → Machines, phones and tablets: every one that reaches this computer, whether it signed in with GitHub or paired with a
// code (`phonesModel.ts`). "Add phone" opens the way that fits; the two ways lead to each other.
import { SmartPhone01Icon, Tablet01Icon } from '@hugeicons/core-free-icons'
import type { ConnectStatus } from '../../../../packages/kybern-client/src/types.ts'
import { askToRemove } from '../connect/Notices.tsx'
import { openConnectSheet, useConnect } from '../connect/store.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { DialogBody, DialogFooter, DialogHeader } from '../kit/Dialog.tsx'
import { SheetRows } from '../kit/SheetRows.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog } from '../nav/overlay.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { useApp } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { refreshAccess, useAccess } from './access.ts'
import { OpenRow, Row, Section, SectionHeading, useSettingsModal } from './controls.tsx'
import { closeMachinesSheet, openMachinesSheet } from './machinesSheet.ts'
import type { PhoneRow } from './phonesModel.ts'
import { RowDetail, RowValue } from './type.tsx'

const PHONE = glyph(SmartPhone01Icon), TABLET = glyph(Tablet01Icon)

/** The code of the account, which works everywhere, unless this person goes without an account and has another way already. */
export function addPhone(connect: ConnectStatus | null, ownNetwork: boolean) {
  if (connect?.allowed && (connect.account || !ownNetwork)) openConnectSheet('phone')
  else showEnvironmentDialog({ kind: 'pair' })
}

export function Phones({ phones, ownNetwork }: { phones: PhoneRow[]; ownNetwork: boolean }) {
  const t = useTheme()
  const connect = useConnect()
  const open = useApp((s) => s.status === 'open')
  const { error } = useAccess()
  const add = <Button testId="phone-add" icon={N.plus} disabled={!open} onClick={() => addPhone(connect, ownNetwork)}>Add phone</Button>
  if (!phones.length && !error) return <><SectionHeading key="heading" title="Phones and tablets" accessory={add} /><div key="gap" style={{ height: 24 }} /></>
  return <Section title="Phones and tablets" accessory={add}>
    {error && <div key="problem" style={{ padding: 8 }}><ProblemLine error={error} action="list your phones" retry={() => void refreshAccess()} testId="phones-problem" /></div>}
    {phones.map((phone) => <OpenRow key={phone.id} testId={`phone-${phone.id}`} title={phone.name} label={`${phone.name}, ${phone.status}`} lead={<Icon source={phone.tablet ? TABLET : PHONE} size={18} color={t.iconTertiary} />}
      detail={<div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{phone.active && <StatusDot tone="good" />}<RowDetail>{phone.status}</RowDetail></div>} onOpen={() => openMachinesSheet({ kind: 'phone', id: phone.id })} />)}
  </Section>
}

const day = (date: string) => new Date(date).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })

export function PhoneSheet({ phone }: { phone: PhoneRow }) {
  useSettingsModal(true)
  return <Dialog onClose={closeMachinesSheet} width={480} testId="phone-sheet">
    <DialogHeader title={phone.name} description={phone.status} onClose={closeMachinesSheet} />
    <DialogBody footer>
      <SheetRows>
        {phone.system && <Row key="system" title="System"><RowValue>{phone.system}</RowValue></Row>}
        <Row key="added" title="Added"><RowValue>{day(phone.addedAt)}</RowValue></Row>
        <Row key="how" title="Signed in with"><RowValue>{phone.onAccount ? 'GitHub' : 'A code'}</RowValue></Row>
      </SheetRows>
    </DialogBody>
    <DialogFooter>
      <Button size="lg" variant="ghost" danger testId="phone-remove" onClick={() => { closeMachinesSheet(); askToRemove({ kind: phone.onAccount ? 'device' : 'pairing', id: phone.id, name: phone.name, tokens: phone.tokens }) }}>Remove…</Button>
      <div style={{ flexGrow: 1 }} />
    </DialogFooter>
  </Dialog>
}
