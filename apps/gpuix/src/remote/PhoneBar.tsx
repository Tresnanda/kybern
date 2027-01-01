// The one line over a phone: which phone it is (the menu has every other one, on every machine), the control button, and the
// buttons used all the time. Everything else is in one menu.
import type { ReactNode } from 'react'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { MENU } from '../kit/menuRow.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator, MenuSub, Tip } from '../nav/overlay.tsx'
import { showSandboxSheet } from '../sandboxes/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { REMOTE_ICONS } from './icons.ts'
import { namesPlaces, PERMISSIONS, phoneGroups, phoneNeeds, PLACES, takesInput, TEXT_SIZES, waitingHosts, type Need, type Phone, type PhoneHost, type PhoneView } from './model.ts'
import { ControlButton } from './Screen.tsx'
import { lookAtPhone, pressPhone, setPhone, stopPhone, useRemote, useScreen } from './store.ts'

export const newAndroid = () => showSandboxSheet({ kind: 'new', system: 'android' })

export interface PhoneMoves {
  pick: (phone: Phone) => void
  ask: (host: PhoneHost, need: Need) => void
  /** A picture of it, for the message. */
  shoot: (phone: Phone) => void
  /** Out of the panel, over the chat or into a tab. Unset where the phone is already there. */
  float?: () => void
  tab?: () => void
  /** Add an iPhone that runs at a sandbox service. Unset where none has Macs. */
  iphone?: (() => void) | undefined
}

export function PhoneBar({ view, here, moves }: { view: PhoneView; here: string | undefined; moves: PhoneMoves }) {
  const phone = view.show === 'phone' ? view.phone : undefined
  const screen = useScreen(phone?.id ?? null)
  const live = screen?.phase === 'live'
  return <div testId="phone-bar" style={{ display: 'flex', alignItems: 'center', gap: 4, height: 40, flexShrink: 0, paddingLeft: 8, paddingRight: 8 }}>
    <PhonePicker view={view} here={here} moves={moves} />
    <div style={{ flexGrow: 1 }} />
    {phone && <ControlButton id={phone.id} />}
    {/* A press on the phone's own button is input like any other: it waits while an agent has the phone. */}
    {phone && live && takesInput(screen) && <Tip label="Home" side="bottom"><IconButton testId="phone-home" icon={N.home} label="Home" size="sm" onClick={() => pressPhone(phone.id, 'home')} /></Tip>}
    {phone && live && <Tip label="Take a screenshot" side="bottom"><IconButton testId="phone-screenshot" icon={REMOTE_ICONS.screenshot} label="Take a screenshot" size="sm" onClick={() => moves.shoot(phone)} /></Tip>}
    {phone && <PhoneMenu phone={phone} moves={moves} />}
  </div>
}

const KIND: Record<Need, string> = { xcode: 'iPhone', xcode_setup: 'iPhone', ios: 'iPhone', android: 'Android emulator', emulator: 'Android emulator' }

function PhonePicker({ view, here, moves }: { view: PhoneView; here: string | undefined; moves: PhoneMoves }) {
  const { phones, hosts } = useRemote()
  const names = namesPlaces(phones, hosts)
  const shown = view.show === 'phone' ? { name: view.phone.name, place: view.phone.place.name } : view.show === 'need' ? { name: KIND[view.need], place: view.host.name } : { name: 'Phones', place: undefined }
  const groups = phoneGroups(phones, hosts, here), waiting = waitingHosts(hosts)
  const adds = <>
    {moves.iphone && <MenuItem id="add-iphone" testId="phone-add-iphone" label="iPhone in a sandbox…" onSelect={moves.iphone} />}
    <MenuItem id="add-sandbox" testId="phone-add-sandbox" label="Android in a sandbox…" onSelect={newAndroid} />
    {phoneNeeds(hosts).map(({ host, need }) => <MenuItem key={`${host.id}:${need}`} id={`add-${host.id}-${need}`} testId={`phone-add-${host.id}-${need}`} label={names ? `${KIND[need]} on ${host.name}` : KIND[need]} onSelect={() => moves.ask(host, need)} />)}
  </>
  return <Menu testId="phone-picker" minWidth={264} trigger={(open) => <PickerChip bare square truncate maxWidth={240} open={open} secondary={names ? shown.place : undefined} label={shown.place && names ? `${shown.name} on ${shown.place}` : shown.name}>{shown.name}</PickerChip>}>
    {/* A Mac brings a dozen simulators: the list scrolls, and what adds a phone stays under it. */}
    {(groups.length > 0 || waiting.length > 0) && <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 440, overflow: 'scroll' }}>
      {groups.flatMap((group, n) => [
        group.label ? <MenuLabel key={`${group.id}:label`}>{group.label}</MenuLabel> : n > 0 ? <MenuSeparator key={`${group.id}:line`} /> : null,
        ...group.phones.map((one) => <MenuItem key={one.id} id={one.id} testId={`phone-${one.id}`} label={one.name} detail={one.detail} checked={view.show === 'phone' && one.id === view.phone.id} onSelect={() => moves.pick(one)} />),
      ])}
      {waiting.length > 0 && <>{groups.length > 0 && <MenuSeparator />}{waiting.map((host) => <HostLine key={host.id} host={host} />)}</>}
    </div>}
    {groups.length > 0 || waiting.length > 0 ? <><MenuSeparator /><MenuSub id="add" testId="phone-add" label="Add a phone" width={232}>{adds}</MenuSub></> : adds}
  </Menu>
}

/** A machine that has nothing to choose from yet. */
function HostLine({ host }: { host: PhoneHost }) {
  const t = useTheme()
  const trail: Partial<Record<PhoneHost['state'], ReactNode>> = { offline: 'Offline', failed: 'Not set up', installing: 'Setting up', old: 'Needs a Kybern update' }
  return <div testId={`phone-host-${host.id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, height: MENU.row, flexShrink: 0, paddingLeft: MENU.px, paddingRight: MENU.px }}>
    <Label color={t.textTertiary} truncate style={{ flexGrow: 1, flexShrink: 1 }}>{host.name}</Label>
    {host.state === 'looking' ? <MatrixLoader alpha={0.6} /> : <Label color={t.textTertiary} size={12}>{trail[host.state] as string}</Label>}
  </div>
}

function PhoneMenu({ phone, moves }: { phone: Phone; moves: PhoneMoves }) {
  const screen = useScreen(phone.id)
  const now = useRemote().phoneSettings[phone.id] ?? {}
  const live = screen?.phase === 'live', mine = !!screen && takesInput(screen), ios = phone.system === 'ios'
  const set = (patch: typeof now) => setPhone(phone.id, patch)
  const press = (button: Parameters<typeof pressPhone>[1]) => () => pressPhone(phone.id, button)
  return <Menu align="end" testId="phone-more" minWidth={248} onOpenChange={(open) => { if (open && live) lookAtPhone(phone.id) }} trigger={() => <IconButton icon={N.ellipsis} label="Phone actions" size="sm" />}>
    {live && <>
      {!ios && <><MenuItem id="back" icon={REMOTE_ICONS.back} label="Back" shortcut="Esc" disabled={!mine} onSelect={press('back')} /><MenuItem id="recents" icon={REMOTE_ICONS.recents} label="Recent apps" disabled={!mine} onSelect={press('recents')} /></>}
      <MenuItem id="rotate" icon={REMOTE_ICONS.rotate} label="Rotate" disabled={!mine} onSelect={press('rotate')} />
      <MenuSeparator />
      <MenuCheckboxItem id="dark" icon={N.moon} label="Dark mode" checked={!!now.dark} disabled={!mine} onCheckedChange={(dark) => set({ dark })} />
      <MenuSub id="text" icon={REMOTE_ICONS.text} label="Text size" disabled={!mine}>{TEXT_SIZES.map((text) => <MenuItem key={text} id={text} label={text} checked={(now.text ?? 'Default') === text} onSelect={() => set({ text })} />)}</MenuSub>
      <MenuSub id="access" icon={REMOTE_ICONS.access} label="Accessibility" disabled={!mine} width={208}>
        <MenuCheckboxItem id="contrast" label="Increase contrast" checked={!!now.contrast} onCheckedChange={(contrast) => set({ contrast })} />
        <MenuCheckboxItem id="stillness" label="Reduce motion" checked={!!now.stillness} onCheckedChange={(stillness) => set({ stillness })} />
      </MenuSub>
      <MenuSub id="place" icon={REMOTE_ICONS.place} label="Location" disabled={!mine}>{PLACES.map((place) => <MenuItem key={place} id={place} label={place} checked={now.place === place} onSelect={() => set({ place })} />)}</MenuSub>
      {now.app && <MenuSub id="permissions" icon={REMOTE_ICONS.permissions} label="Permissions" hint={now.app.name.length > 16 ? `${now.app.name.slice(0, 15).trim()}…` : now.app.name} disabled={!mine}>
        {PERMISSIONS.map((one) => { const may = now.app!.may.includes(one); return <MenuCheckboxItem key={one} id={one} label={one} checked={may} onCheckedChange={() => set({ app: { ...now.app!, may: may ? now.app!.may.filter((other) => other !== one) : [...now.app!.may, one] } })} /> })}
      </MenuSub>}
      {now.app && ios && !phone.real && <MenuItem id="notify" icon={N.bell} label="Send a test notification" disabled={!mine} onSelect={press('notify')} />}
      <MenuSeparator />
      {moves.float && <MenuItem id="float" testId="phone-float" icon={REMOTE_ICONS.float} label="Float over the chat" onSelect={moves.float} />}
    </>}
    {moves.tab && <MenuItem id="tab" testId="phone-open-tab" icon={N.splitRight} label="Open as a tab" onSelect={moves.tab} />}
    {phone.on && !phone.real && (ios || !phone.place.sandbox) && <><MenuSeparator /><MenuItem id="stop" testId="phone-stop" icon={REMOTE_ICONS.power} label="Turn off" onSelect={() => stopPhone(phone.id)} /></>}
  </Menu>
}
