// The phone over the chat, in the mini preview's frame: to watch an agent use it while one writes. It answers to clicks when no
// agent has it; taking it from an agent is for the panel, where Hand back is.
import { useEffect, useState } from 'react'
import { PHONE_OPENED_NOTIFICATION, type PhoneOpenedNotification } from '../../../../packages/kybern-client/src/types.ts'
import { chooseTab, dockGeometry, getDock, setDock, useDock } from '../dock/store.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { Floating } from '../live/Floating.tsx'
import { useElementBounds } from '../native/layout-hooks.ts'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { MINI_CARD, MiniChrome } from '../preview/MiniChrome.tsx'
import { MiniResize, type MiniCorner } from '../preview/MiniResize.tsx'
import { useSidebarWidth, useWindowWidth } from '../shell/layout.ts'
import { load, save } from '../shell/persist.ts'
import { useMachineLive } from '../machines/away.ts'
import { threadHasTab } from '../split/store.ts'
import { getState, localClient, machineOfThreadId, threadClientOrNull, useApp } from '../state.ts'
import { tabKey } from '../tabs/model.ts'
import { useTheme } from '../ui.tsx'
import { REMOTE_ICONS } from './icons.ts'
import { floatSize, pickedPhone, startWords, type Phone } from './model.ts'
import { phoneIdOf, usePhones, usePhoneScreen } from './phones.ts'
import { RemotePicture, ScreenState } from './Screen.tsx'
import { floatPhone, keepPhone, landPhone, useRemote, useScreen } from './store.ts'

const HEIGHT = 'kybern.phone.height', CORNER = 'kybern.phone.corner'

export function PhoneFloat() {
  const { floating, phones } = useRemote()
  usePhones(!!floating)
  useOpened()
  const home = useNav((s) => s.page === 'home' && !s.settingsOpen)
  const phone = floating && pickedPhone(phones, floating.phoneId)
  return floating && phone && home ? <Float key={phone.id} phone={phone} threadId={floating.threadId} /> : null
}

/** A phone that an agent opens is there to be watched: over the chat, unless it is on screen already. */
function useOpened() {
  const connected = useApp((s) => s.status === 'open'), selected = useApp((s) => s.selectedId)
  const machine = selected ? machineOfThreadId(selected) : undefined, reached = useMachineLive(machine)
  useEffect(() => {
    if (!connected) return
    const show = (from: string | undefined) => (payload: unknown) => {
      const opened = payload as PhoneOpenedNotification, { thread_id } = opened, id = phoneIdOf(opened, from)
      keepPhone(thread_id, id)
      const { open, tab } = getDock(thread_id)
      if (thread_id !== getState().selectedId || (open && tab === 'phone') || threadHasTab(thread_id, tabKey({ kind: 'phone', id }))) return
      floatPhone(thread_id, id)
    }
    const here = localClient(), there = selected ? threadClientOrNull(selected) : null
    const stops = [here?.onNotification(PHONE_OPENED_NOTIFICATION, show(undefined)), ...(there && there !== here ? [there.onNotification(PHONE_OPENED_NOTIFICATION, show(machine))] : [])]
    return () => { for (const stop of stops) stop?.() }
  }, [connected, selected, machine, reached])
}

function Float({ phone, threadId }: { phone: Phone; threadId: string }) {
  const t = useTheme()
  const selected = useApp((s) => s.selectedId), title = useApp((s) => s.threads.find((one) => one.id === threadId)?.title)
  const dock = useDock(selected), windowWidth = useWindowWidth(), sidebarWidth = useSidebarWidth(), sidebarOpen = useApp((s) => s.sidebarOpen)
  const insetEnd = dock.open ? dockGeometry(windowWidth, sidebarOpen ? sidebarWidth : 0, dock.width).width : 0
  const bounds = useElementBounds('phone-mini-bounds')?.rect
  usePhoneScreen(phone, true)
  const screen = useScreen(phone.id)
  const [corner, setCorner] = useState<MiniCorner>(() => load<MiniCorner>(CORNER, 'bottom-end'))
  const [height, setHeight] = useState(() => { const saved = load<number>(HEIGHT, 0); return Number.isFinite(saved) && saved > 0 ? saved : 400 })
  const available = bounds ? { width: Math.max(240, bounds.width - insetEnd), height: bounds.height } : undefined
  const size = floatSize(screen?.size ?? phone.size, height, available)
  const [overBody, setOverBody] = useState(false), [overHeader, setOverHeader] = useState(false), [shown, setShown] = useState(false)
  const hover = overBody || overHeader
  useEffect(() => {
    if (hover) { setShown(true); return }
    const timer = setTimeout(() => setShown(false), 170)
    return () => clearTimeout(timer)
  }, [hover])
  const back = () => { landPhone(); keepPhone(threadId, phone.id); chooseTab(threadId, 'phone'); setDock(threadId, { open: true }) }
  const live = screen && (screen.phase === 'live' || screen.phase === 'reconnecting')
  return <Floating insetEnd={insetEnd} defaultCorner="bottom-end" onCornerChange={setCorner} storageKey={CORNER} testId="phone-mini" width={size.width} height={size.height} overlayDrag radius={12} cardStyle={MINI_CARD(t)}>
    <div onMouseEnter={() => setOverBody(true)} onMouseLeave={() => setOverBody(false)} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>
      {live ? <RemotePicture id={phone.id} screen={screen} name={phone.name} room={{ width: size.width - 2, height: size.height - 2 }} radius={11} touch watch />
        : <ScreenState testId="phone-mini-state" icon={REMOTE_ICONS.phone} {...(screen?.phase === 'starting' ? startWords(phone) : { title: !screen || screen.phase === 'off' ? 'Off' : screen.phase === 'lost' || screen.phase === 'blank' ? 'No picture' : 'Connecting' })} busy={screen?.phase === 'starting' || screen?.phase === 'connecting'} />}
      {(hover || shown) && <MiniChrome title={phone.name} otherThread={selected === threadId ? undefined : title} revealed={hover} onHover={setOverHeader}>
        <IconButton icon={N.panelRight} size="sm" testId="phone-mini-return" label="Return to panel" onClick={back} />
        <IconButton icon={N.x} size="sm" testId="phone-mini-close" label="Close phone" onClick={landPhone} />
      </MiniChrome>}
      <MiniResize corner={corner} size={{ w: size.width, h: size.height }} bounds={available && { w: available.width, h: available.height }} onResize={(next) => { setHeight(next.h); save(HEIGHT, next.h) }} />
    </div>
  </Floating>
}
