// The quiet pill beside a transcript line: a fork notice's "Open", an account notice's "Undo", "Continue now" and "Cancel".
import { useState } from 'react'
import { keyboardAnswer } from '../requests/Panel.tsx'
import { ink, Label, rest, useTheme } from '../ui.tsx'

export function RowAction({ testId, label, aria, busy = false, onClick }: { testId: string; label: string; aria: string; busy?: boolean; onClick: () => void }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  return <div testId={testId} role="button" aria-label={aria} aria-disabled={busy || undefined} tabIndex={0} onClick={onClick} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { keyboardAnswer(); onClick() } }}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
    style={{ display: 'flex', alignItems: 'center', height: 20, flexShrink: 0, paddingLeft: 8, paddingRight: 8, borderRadius: 10, backgroundColor: ink(t, 0.06), cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1, hover: { backgroundColor: ink(t, 0.1) } }}>
    <Label color={rest(t, hover)} size={12} lineHeight={16}>{label}</Label>
  </div>
}
