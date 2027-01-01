// A phone beside the chat: an iPhone simulator on one of the person's Macs, or Android in a sandbox, an emulator or on a cable. The
// same view stands in the right sidebar and in a tab, where every phone has a tab of its own. Leaving it never turns the phone off.
import { useEffect } from 'react'
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { problemOf } from '../../../../packages/kybern-client/src/problem.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { closeTab as closePanel, getDock, setDock } from '../dock/store.ts'
import { ProblemState } from '../kit/Problem.tsx'
import { problemProps } from '../problems/props.ts'
import { useAddIphone } from '../sandboxes/NewIphone.tsx'
import { closeTabAction, openTab } from '../tabs/open.ts'
import { tabKey } from '../tabs/model.ts'
import { ink, useTheme } from '../ui.tsx'
import { REMOTE_ICONS } from './icons.ts'
import { phoneView, pickedPhone, pictureRect, type Phone, type Size } from './model.ts'
import { phoneHome } from './open.ts'
import { PhoneBar, type PhoneMoves } from './PhoneBar.tsx'
import { isHere, usePhones, usePhoneScreen } from './phones.ts'
import { AgentsQuestion, PhoneSetup } from './PhoneSetup.tsx'
import { RemotePicture, ScreenState, useRoom } from './Screen.tsx'
import { askSetup, floatPhone, getRemote, keepPhone, landPhone, pickPhone, reconnect, shootPhone, startPhone, useRemote, useScreen } from './store.ts'

/** Around the phone, which would otherwise touch the line above and the edges of the panel. */
const MARGIN = 16
/** A phone's rounded corner, as a share of its width. An emulator draws up to its corners, and a round one would cut off its clock. */
const CORNER = { ios: 0.13, android: 0.05 }

/** The phone left the sidebar: a panel with nothing else in it closes. */
function leavePanel(threadId: string) {
  closePanel(threadId, 'phone')
  if (!getDock(threadId).tabs.length) setDock(threadId, { open: false })
}

export function PhonePane({ thread, tab }: { thread: Thread; /** Unset in the right sidebar. */ tab?: { leafId: string; id?: string } }) {
  const t = useTheme()
  usePhones()
  const { phones, hosts, picked, asked } = useRemote()
  const here = phoneHome(thread)
  // A tab has its own phone, so what it is asked to set up is its own too.
  const key = tab ? `${thread.id}:${tab.id ?? ''}` : thread.id
  const view = phoneView({ phones, hosts, picked: tab?.id ?? picked[key], need: asked[key], here })
  const shown = view.show === 'phone' ? view.phone.id : undefined
  useEffect(() => { if (shown && !tab?.id) keepPhone(key, shown) }, [shown, key, tab?.id])
  // It is in one place at a time.
  useEffect(() => { const { floating, phones: all } = getRemote(); if (shown && pickedPhone(all, floating?.phoneId)?.id === shown) landPhone() }, [shown])
  const [ref, room] = useRoom()
  const iphone = useAddIphone(thread, key)
  const own = (phone: Phone) => { if (tab && phone.id !== tab.id) { openTab(thread.id, { kind: 'phone', id: phone.id }, { leaf: tab.leafId }); closeTabAction(tab.leafId, tabKey({ kind: 'phone', id: tab.id })) } }
  const moves: PhoneMoves = {
    pick: (phone) => { pickPhone(key, phone); own(phone) },
    ask: (host, need) => askSetup(key, host.id, need),
    shoot: (phone) => shootPhone(phone.id, thread.id),
    iphone,
    ...(shown ? { float: () => { floatPhone(thread.id, shown); if (tab) closeTabAction(tab.leafId, tabKey({ kind: 'phone', id: tab.id })); else leavePanel(thread.id) } } : {}),
    ...(shown && !tab ? { tab: () => { openTab(thread.id, { kind: 'phone', id: shown }); leavePanel(thread.id) } } : {}),
  }
  return <div testId="phone-pane" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 }}>
    {/* Nothing to choose from: the one button below is all there is. */}
    {(phones.length > 0 || view.show === 'need') && <PhoneBar view={view} here={here} moves={moves} />}
    <div ref={ref} style={{ display: 'flex', flexGrow: 1, minWidth: 0, minHeight: 0, position: 'relative' }}>
      {view.show !== 'phone' ? <PhoneSetup view={view} iphone={iphone} /> : room && <PhoneScreen phone={view.phone} room={room} color={ink(t, 0.12)} />}
    </div>
    {view.show === 'phone' && (view.phone.system === 'ios' || !view.phone.place.sandbox) && <AgentsQuestion />}
  </div>
}

function PhoneScreen({ phone, room, color }: { phone: Phone; room: Size; color: string }) {
  usePhoneScreen(phone)
  const screen = useScreen(phone.id)
  const inner = { width: Math.max(1, room.width - 2 * MARGIN), height: Math.max(1, room.height - 2 * MARGIN + 8) }
  const rect = pictureRect(inner, screen?.size ?? phone.size)
  const radius = Math.round(rect.width * CORNER[phone.system])
  const phase = screen?.phase ?? 'off'
  const shown = phase === 'live' || phase === 'reconnecting' || phase === 'lost'
  const again = { label: 'Try again', onClick: () => reconnect(phone.id) }
  return <div style={{ position: 'absolute', left: MARGIN + rect.x, top: MARGIN - 8 + rect.y, width: rect.width, height: rect.height, display: 'flex' }}>
    {/* The phone's outline, there before its picture is. */}
    <div style={{ position: 'absolute', left: -1, top: -1, width: rect.width + 2, height: rect.height + 2, borderRadius: radius + 1, borderWidth: 1, borderColor: color, pointerEvents: 'none' }} />
    {shown && screen && <RemotePicture id={phone.id} screen={screen} name={phone.name} room={rect} radius={radius} touch />}
    {phase === 'off' && <ScreenState testId="phone-off" icon={REMOTE_ICONS.phone} title={`${phone.name} is off`} body={phone.place.asleep && phone.place.price ? `It costs ${phone.place.price} while it’s on.` : undefined} action={{ label: 'Start', onClick: () => startPhone(phone.id) }} />}
    {phase === 'starting' && <ScreenState testId="phone-starting" icon={REMOTE_ICONS.phone} title={`Starting ${phone.name}`} body={phone.place.asleep && phone.place.price ? 'Its Mac takes a few minutes.' : phone.fresh ? 'The first start takes longer.' : undefined} busy />}
    {phase === 'connecting' && <ScreenState testId="phone-connecting" icon={REMOTE_ICONS.phone} title="Connecting" busy />}
    {phase === 'reconnecting' && <ScreenState testId="phone-reconnecting" icon={REMOTE_ICONS.phone} title="Reconnecting" busy />}
    {phase === 'failed' && <FailedPhone phone={phone} error={screen?.error} />}
    {phase === 'blank' && <ProblemState testId="phone-blank" tone="neutral" icon="alert" title="The picture isn’t arriving" body={`${phone.name} is still running.`} primary={again} detail={screen?.detail} />}
    {phase === 'lost' && <ProblemState testId="phone-lost" tone="neutral" icon="offline" title={`${phone.name} can’t be reached`} body={isHere(phone.place.id) ? undefined : `Check that ${phone.place.name} is on.`} primary={again} detail={screen?.detail} />}
  </div>
}

/** It didn't start, or can't be used. A phone somebody holds has to allow this computer itself, so there is nothing to press here. */
function FailedPhone({ phone, error }: { phone: Phone; error: unknown }) {
  const said = problemProps(describeProblem(error, { action: `use ${phone.name}` })), { title, body, detail } = said
  const waits = problemOf(error)?.subject === 'phone_not_allowed'
  const again = { label: 'Try again', onClick: () => reconnect(phone.id) }
  return <ProblemState testId="phone-problem" tone="neutral" icon={waits ? REMOTE_ICONS.phone : 'alert'} title={title} body={body} {...(waits ? {} : { ...(said.primary ? { primary: said.primary, secondary: again } : { primary: again }), detail })} />
}
