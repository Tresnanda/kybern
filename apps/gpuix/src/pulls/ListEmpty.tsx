import type { ReactNode } from 'react'
import { Label, useTheme } from '../ui.tsx'

/** Nothing to list on a Pull requests, Actions or Issues page: centred like the page's problems. */
export function ListEmpty({ title, body, children }: { title: string; body?: string; children?: ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, paddingLeft: 24, paddingRight: 24, paddingTop: 96, paddingBottom: 24 }}>
    <Label color={t.text} size={15} lineHeight={22} weight={600} style={{ textAlign: 'center', maxWidth: 320 }}>{title}</Label>
    {body && <Label color={t.textSecondary} size={13} lineHeight={20} style={{ textAlign: 'center', maxWidth: 300 }}>{body}</Label>}
    {children && <div style={{ display: 'flex', marginTop: 8 }}>{children}</div>}
  </div>
}
