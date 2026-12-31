// What goes inside a `Dialog` (`nav/overlay.tsx`), for every sheet and dialog in the app: one title row, one body, one row of
// buttons, and the field, hint, error and disclosure lines between them. A sheet that needs another look changes it here.
// A list to choose from is `machines/MachineChoices.tsx`; a yes-or-no about losing something is `kit/AlertDialog.tsx`.
import { useWindowSize } from '@gpuix/react'
import type { ReactNode } from 'react'
import { Chevron } from '../motion/Chevron.tsx'
import { N } from '../nav/glyphs.ts'
import { useDialogClose } from '../nav/overlay.tsx'
import { Label, tone, useTheme } from '../ui.tsx'
import { IconButton } from './IconButton.tsx'

const TRIANGLE = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><path d="M1.6 0.4 9.2 5 1.6 9.6Z" fill="#000"/></svg>'

/** What the sheet is for, one line on what the person can't see from it, and the way out. */
export function DialogHeader({ title, description, onClose }: { title: string; description?: string; onClose: () => void }) {
  const t = useTheme()
  // The X plays the dialog's exit when it can (a pointer press); `onClose` runs when the exit ends.
  const exit = useDialogClose()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 16, paddingRight: 48, paddingTop: 16, paddingBottom: 12, position: 'relative' }}>
    <Label color={t.text} size={18} lineHeight={22} weight={600}>{title}</Label>
    {description && <Label color={t.textSecondary} size={14} lineHeight={19}>{description}</Label>}
    <IconButton testId="dialog-close" label="Close" icon={N.x} onClick={() => (exit ? exit(onClose) : onClose())} style={{ position: 'absolute', top: 8, right: 8 }} />
  </div>
}

/** The content, flush under the header; `scroll` when it can outgrow the window. */
export function DialogBody({ children, footer = false, testId, scroll = false }: { children: ReactNode; footer?: boolean; testId?: string; scroll?: boolean }) {
  const size = useWindowSize({ intervalMs: 250 })
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingLeft: 16, paddingRight: 16, paddingBottom: footer ? 12 : 16, ...(scroll ? { maxHeight: size.height - 100, minHeight: 0, flexShrink: 1, overflowY: 'scroll' } : {}) }}>{children}</div>
}

/** The actions, at the trailing end: Cancel, then the one main action. */
export function DialogFooter({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>{children}</div>
}

/** A label over its control. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><Label color={tone(t, .8)} size={13} lineHeight={18} weight={500}>{label}</Label>{children}</div>
}

/** A line of help. */
export function Hint({ children, center = false, color }: { children: ReactNode; center?: boolean; color?: string }) {
  const t = useTheme()
  return <Label color={color ?? t.textSecondary} size={13} lineHeight={18} style={center ? { textAlign: 'center' } : undefined}>{children}</Label>
}

/** What is wrong, in red, announced. */
export function ErrorText({ children, testId }: { children: ReactNode; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} role="alert"><Label color={t.red} size={13} lineHeight={18}>{children}</Label></div>
}

/** The `<details>` summary the desktop shows: a small solid triangle that turns down when open (220 ms, the disclosure curve). */
export function Disclosure({ label, open, toggle, testId }: { label: string; open: boolean; toggle: () => void; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} role="button" tabIndex={0} aria-expanded={open} onClick={toggle} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }} style={{ display: 'flex', alignItems: 'center', alignSelf: 'flex-start', gap: 5, paddingTop: 4, paddingBottom: 4, cursor: 'pointer' }}>
    <Chevron source={TRIANGLE} size={11} color={t.textSecondary} open={open} />
    <Hint>{label}</Hint>
  </div>
}
