// What starts or finds a conversation, above the threads.
import type { ReactNode } from 'react'
import { useState } from 'react'
import { Icon } from '../icons.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { N } from '../nav/glyphs.ts'
import { newThread } from '../nav/history.ts'
import { setNav } from '../nav/store.ts'
import { pressRow } from '../shell/motion.ts'
import { Label, useTheme } from '../ui.tsx'
import { openSessions } from './sessions.ts'
import { accent, accentActive, INSET, quiet, restingIcon, resting, ROW } from './rowStyle.ts'

export function SidebarNav({ draftActive, hasDraft }: { draftActive: boolean; hasDraft: boolean }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, paddingTop: 10, paddingBottom: 6, ...INSET }}>
      <NavRow icon={N.newThread} label="New chat" shortcut={['⌘', 'N']} active={draftActive} onClick={() => newThread()} testId="new-chat"
        trailing={hasDraft ? <Icon source={N.pencil} size={12} color={quiet(t)} /> : undefined} />
      <NavRow icon={N.search} label="Search" shortcut={['⌘', 'K']} onClick={() => setNav({ paletteOpen: true })} testId="sidebar-search" />
      <NavRow icon={N.clock} label="Resume session" onClick={() => openSessions()} testId="resume-session" />
    </div>
  )
}


function NavRow({ icon, label, shortcut, active = false, trailing, onClick, testId }: { icon: string; label: string; shortcut?: string[]; active?: boolean; trailing?: ReactNode; onClick: () => void; testId: string }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const fill = active ? accentActive(t) : hover ? accent(t) : undefined
  return (
    <div
      testId={testId}
      role="button"
      aria-label={label}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
      style={{ ...ROW, ...(fill ? { backgroundColor: fill } : {}), ...pressRow(t, active ? accentActive(t) : accent(t)) }}
    >
      <Icon source={icon} size={16} color={active ? t.text : restingIcon(t)} style={{ flexShrink: 0, pointerEvents: 'none' }} />
      <Label color={active ? t.text : resting(t)} truncate style={{ flexGrow: 1, pointerEvents: 'none' }}>{label}</Label>
      {shortcut && hover ? <Kbd keys={shortcut} /> : trailing}
    </div>
  )
}
