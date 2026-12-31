import { useMemo, useState } from 'react'
import { inSpace } from '../../../../packages/kybern-client/src/spaces.ts'
import { attentionItems, type AttentionKind } from '../../../../packages/kybern-client/src/threadAttention.ts'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { ContextMenu, MenuItem, MenuLabel } from '../nav/overlay.tsx'
import { getNav, setNav, useNav } from '../nav/store.ts'
import { useCurrentSpaceId } from '../spaces/current.ts'
import { useApp } from '../state.ts'
import type { Theme } from '../theme.ts'
import { useTheme } from '../ui.tsx'
import { SidebarIconButton } from './rows.tsx'

/** yellow = waiting on you, red = failed, blue = finished (`NotificationBell` `KIND_DOT`). */
const KIND_DOT: Record<AttentionKind, (t: Theme) => string> = {
  blocked: (t) => (t.variant === 'dark' ? 'rgba(255, 223, 32, 0.9)' : '#f0b100'),
  failed: (t) => (t.variant === 'dark' ? 'rgba(255, 100, 103, 0.9)' : '#fb2c36'),
  done: (t) => (t.variant === 'dark' ? 'rgba(81, 162, 255, 0.9)' : '#2b7fff'),
}

/** The bell filters the panel to threads that need attention; right-click to dismiss. */
export function NotificationBell() {
  const t = useTheme()
  const allThreads = useApp((s) => s.threads)
  const everyProject = useApp((s) => s.projects)
  const spaceId = useCurrentSpaceId()
  // The bell covers the active space; the rail's space tiles cover the others.
  const threads = useMemo(() => allThreads.filter((thread) => inSpace(thread.project_id, everyProject, spaceId)), [allThreads, everyProject, spaceId])
  const unread = useNav((s) => s.unread)
  const attentionDismissals = useNav((s) => s.attentionDismissals)
  const pending = useNav((s) => s.pending)
  const active = useNav((s) => s.attentionFilter)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const items = useMemo(() => attentionItems(threads, { unread, attentionDismissals, pending }), [threads, unread, attentionDismissals, pending])
  const top = items[0]?.kind
  // The threads it filters are on Home.
  const toggle = () => {
    if (getNav().page !== 'home' || getNav().settingsOpen) { goPage('home'); return setNav({ attentionFilter: true }) }
    setNav({ attentionFilter: !getNav().attentionFilter })
  }
  const dismissAll = () => {
    const dismissals = { ...getNav().attentionDismissals }
    for (const item of items) dismissals[item.thread.id] = item.thread.last_seq
    setNav({ unread: {}, attentionDismissals: dismissals })
  }
  return (
    <div
      style={{ display: 'flex' }}
      onAuxClick={(e) => {
        if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 })
      }}
    >
      <div style={{ position: 'relative', display: 'flex' }}>
      <SidebarIconButton
        icon={N.bell}
        glyph={18}
        tooltipSide="right"
        style={{ width: 36, height: 36, borderRadius: 10 }}
        active={active}
        label={active ? 'Show all threads' : 'Show threads that need attention'}
        tooltip={active ? 'Show all threads' : items.length > 0 ? `${items.length} need attention` : 'Threads that need attention'}
        onClick={toggle}
        testId="sidebar-bell"
      />
        {top && <div style={{ position: 'absolute', top: 8, right: 8, width: 6, height: 6, borderRadius: 3, backgroundColor: KIND_DOT[top](t), pointerEvents: 'none' }} />}
      </div>
      {menuAt && (
        <ContextMenu at={menuAt} onClose={() => setMenuAt(null)} width={224}>
          <MenuLabel>Notifications</MenuLabel>
          <MenuItem id="toggle" icon={N.bell} label={active ? 'Show all threads' : 'Show notifications'} onSelect={toggle} />
          <MenuItem id="dismiss" icon={N.check} label="Dismiss all" disabled={items.length === 0} onSelect={dismissAll} />
        </ContextMenu>
      )}
    </div>
  )
}
