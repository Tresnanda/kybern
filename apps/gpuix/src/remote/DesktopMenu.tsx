// "Desktop" in the + menus: it opens the one desktop there is, or lists them. Nothing renders without one.
import { listedWord } from '../../../../packages/kybern-client/src/sandboxList.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { MenuItem, MenuSub } from '../nav/overlay.tsx'
import { ServiceTile } from '../sandboxes/ServiceTile.tsx'
import type { Tab } from '../tabs/model.ts'
import { REMOTE_ICONS } from './icons.ts'
import { useDesktops } from './projectDesktops.ts'
import { hasDesktop } from './store.ts'

const AWAKE = new Set(['waiting', 'working', 'on'])

export function DesktopMenu({ thread, testId, onOpen }: { thread: Thread; testId: string; onOpen: (tab: Tab) => void }) {
  const { desktops } = useDesktops(thread)
  const own = hasDesktop(thread) ? thread.sandbox?.box_id : undefined
  const others = desktops.filter((one) => one.box !== own)
  const open = (box?: string) => onOpen({ kind: 'desktop', ...(box && box !== own ? { box } : {}) })
  if (!own && !others.length) return null
  if (others.length + (own ? 1 : 0) === 1) return <MenuItem id="desktop" testId={testId} icon={REMOTE_ICONS.desktop} label="Desktop" onSelect={() => open(own ?? others[0]!.box)} />
  return <MenuSub id="desktop" testId={testId} icon={REMOTE_ICONS.desktop} label="Desktop" width={232}>
    {own && !desktops.some((one) => one.box === own) && <MenuItem id="desktop-own" testId={`${testId}-${own}`} iconNode={<ServiceTile service={thread.sandbox!.service} size={14} />} label={thread.sandbox!.name || 'This sandbox'} onSelect={() => open()} />}
    {desktops.map((one) => <MenuItem key={one.box} id={`desktop-${one.box}`} testId={`${testId}-${one.box}`} iconNode={<ServiceTile service={one.service} size={14} />} label={one.name} detail={AWAKE.has(one.state) ? undefined : listedWord(one)} onSelect={() => open(one.box)} />)}
  </MenuSub>
}
