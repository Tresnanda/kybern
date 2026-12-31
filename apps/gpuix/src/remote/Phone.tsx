// A phone beside the chat: an iPhone simulator on one of the person's Macs, or Android in a sandbox. The same view stands in the
// right sidebar and in a tab. One line names the phone, opens the others and has the control button; the rest is the phone.
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { ProblemState } from '../kit/Problem.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '../nav/overlay.tsx'
import { machineOfThreadId } from '../state.ts'
import { openTab } from '../tabs/open.ts'
import { ink, useTheme } from '../ui.tsx'
import { showSandboxSheet } from '../sandboxes/store.ts'
import { REMOTE_ICONS } from './icons.ts'
import { phoneGroups, pictureRect, type Phone, type Size } from './model.ts'
import { ControlButton, RemotePicture, ScreenState, useRoom } from './Screen.tsx'
import { desktopId, pickPhone, reconnect, startPhone, stopPhone, usePhone, useRemote, useScreen } from './store.ts'

/** Around the phone, which would otherwise touch the line above and the edges of the panel. */
const MARGIN = 16
/** A phone's rounded corner, as a share of its width. */
const CORNER = 0.13

export function PhonePane({ thread, inTab = false }: { thread: Thread; /** It is a tab already: nothing offers to open one. */ inTab?: boolean }) {
  const t = useTheme()
  const here = machineOfThreadId(thread.id) ?? machineHub().localMachineId ?? undefined
  const phone = usePhone(thread, here)
  const [ref, room] = useRoom()
  if (!phone) return <div style={{ display: 'flex', flexGrow: 1, minHeight: 0, position: 'relative' }}><ScreenState testId="phone-none" icon={REMOTE_ICONS.phone} title="No phones" body="iPhones run on a Mac with Xcode, Android in a sandbox." action={{ label: 'New Android sandbox', onClick: () => showSandboxSheet({ kind: 'new', system: 'android' }) }} /></div>
  return <div testId="phone-pane" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 }}>
    <div testId="phone-bar" style={{ display: 'flex', alignItems: 'center', gap: 4, height: 40, flexShrink: 0, paddingLeft: 8, paddingRight: 8 }}>
      <PhonePicker thread={thread} phone={phone} here={desktopId(thread) ?? here} />
      <div style={{ flexGrow: 1 }} />
      <ControlButton id={phone.id} />
      <PhoneMenu thread={thread} phone={phone} inTab={inTab} />
    </div>
    <div ref={ref} style={{ display: 'flex', flexGrow: 1, minWidth: 0, minHeight: 0, position: 'relative' }}>
      {room && <PhoneScreen phone={phone} room={room} color={ink(t, 0.12)} />}
    </div>
  </div>
}

function PhoneScreen({ phone, room, color }: { phone: Phone; room: Size; color: string }) {
  const screen = useScreen(phone.id)
  const inner = { width: Math.max(1, room.width - 2 * MARGIN), height: Math.max(1, room.height - 2 * MARGIN + 8) }
  const rect = pictureRect(inner, screen?.size ?? phone.size)
  const radius = Math.round(rect.width * CORNER)
  const phase = screen?.phase ?? 'off'
  const shown = phase === 'live' || phase === 'reconnecting' || phase === 'lost'
  return <div style={{ position: 'absolute', left: MARGIN + rect.x, top: MARGIN - 8 + rect.y, width: rect.width, height: rect.height, display: 'flex' }}>
    {/* The phone's outline, there before its picture is. */}
    <div style={{ position: 'absolute', left: -1, top: -1, width: rect.width + 2, height: rect.height + 2, borderRadius: radius + 1, borderWidth: 1, borderColor: color, pointerEvents: 'none' }} />
    {shown && screen && <RemotePicture id={phone.id} screen={screen} name={phone.name} room={rect} radius={radius} touch />}
    {phase === 'off' && <ScreenState testId="phone-off" icon={REMOTE_ICONS.phone} title={`${phone.name} is off`} action={{ label: 'Start', onClick: () => startPhone(phone.id) }} />}
    {(phase === 'starting' || phase === 'connecting') && <ScreenState testId="phone-starting" icon={REMOTE_ICONS.phone} title={phase === 'starting' ? `Starting ${phone.name}` : 'Connecting'} busy />}
    {phase === 'reconnecting' && <ScreenState testId="phone-reconnecting" icon={REMOTE_ICONS.phone} title="Reconnecting" busy />}
    {phase === 'lost' && <ProblemState testId="phone-lost" tone="neutral" icon="offline" title={`${phone.name} can’t be reached`} body={`Check that ${phone.place.name} is on.`} primary={{ label: 'Try again', onClick: () => reconnect(phone.id) }} detail={screen?.detail} />}
  </div>
}

/** The phone's name and where it runs; the menu has the others, by machine. */
function PhonePicker({ thread, phone, here }: { thread: Thread; phone: Phone; here: string | undefined }) {
  const groups = phoneGroups(useRemote().phones, here)
  return <Menu testId="phone-picker" minWidth={248} trigger={(open) => <PickerChip bare square truncate maxWidth={260} open={open} secondary={phone.place.name} label={`${phone.name} on ${phone.place.name}`}>{phone.name}</PickerChip>}>
    {groups.flatMap((group) => [
      <MenuLabel key={`${group.id}:label`}>{group.name}</MenuLabel>,
      ...group.phones.map((one) => <MenuItem key={one.id} id={one.id} testId={`phone-${one.id}`} label={one.name} detail={one.detail} checked={one.id === phone.id} onSelect={() => pickPhone(thread.id, one)} />),
    ])}
  </Menu>
}

function PhoneMenu({ thread, phone, inTab }: { thread: Thread; phone: Phone; inTab: boolean }) {
  return <Menu align="end" testId="phone-more" minWidth={208} trigger={() => <IconButton icon={N.ellipsis} label="Phone actions" size="sm" />}>
    <MenuItem id="home" icon={N.home} label="Home" disabled={!phone.on} onSelect={() => {}} />
    <MenuItem id="rotate" icon={N.refresh} label="Rotate" disabled={!phone.on} onSelect={() => {}} />
    {!inTab && <><MenuSeparator /><MenuItem id="tab" testId="phone-open-tab" icon={N.splitRight} label="Open beside the chat" onSelect={() => openTab(thread.id, { kind: 'phone' })} /></>}
    <MenuSeparator />
    <MenuItem id="stop" icon={N.stop} label="Turn off" disabled={!phone.on} onSelect={() => stopPhone(phone.id)} />
  </Menu>
}

