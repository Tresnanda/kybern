// The one shape of every sandbox sheet: a title that names the task, one or two lines on what it means, what this step needs,
// and one row of buttons of one size. The main action is at the trailing end with Cancel beside it; the one other way, or the
// way back from it, is the quiet button at the leading end. Nothing in the body looks like one of these buttons. A sheet keeps
// its `Dialog` while its steps change, so going on or back never plays its entrance again.
import type { ReactNode } from 'react'
import { DialogHeader, DialogBody, DialogFooter, Hint } from '../kit/Dialog.tsx'
import { Button } from '../kit/Button.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { openQuietly } from '../platform/os.ts'
import { describe } from '../problems/describe.ts'
import type { Failure } from '../problems/Line.tsx'
import { problemProps } from '../problems/props.ts'
import { Label, useTheme } from '../ui.tsx'
import { showSandboxSheet } from './store.ts'

export const close = () => showSandboxSheet(null)

/** The names of the two ways, the same in every sheet that has both. */
export const IN_BROWSER = 'Continue in browser'
export const USE_BROWSER = 'Use the browser instead'

export interface SheetAction {
  label: string
  onClick: () => void
  testId: string
}

export function SandboxSheetFrame({ testId, width = 440, children }: { testId: string; width?: number; children: ReactNode }) {
  return <Dialog sheet onClose={close} width={width} testId={testId}>{children}</Dialog>
}

export function SheetStep({ testId, title, description, children, other, primary }: {
  testId: string
  title: string
  description?: string
  children?: ReactNode
  /** The quiet second way, or the way back from it. */
  other?: SheetAction
  /** Return runs it: from the field when the step has one, else because it has the focus. */
  primary?: SheetAction & { /** It opens a page in the browser. */ page?: boolean; busy?: boolean; disabled?: boolean; focus?: boolean }
}) {
  return <>
    <DialogHeader title={title} description={description} onClose={close} />
    <DialogBody footer>
      {children ? <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingTop: 8 }}>{children}</div> : <div style={{ height: 4 }} />}
    </DialogBody>
    <DialogFooter>
      {other && <div style={{ display: 'flex', flexGrow: 1 }}><Button size="lg" variant="ghost" style={{ marginLeft: -12 }} testId={other.testId} onClick={other.onClick}>{other.label}</Button></div>}
      <CancelButton testId={`${testId}-cancel`} />
      {primary && <Button key={primary.testId} size="lg" variant="primary" autoFocus={primary.focus} iconAfter={primary.page ? N.external : undefined} testId={primary.testId} busy={primary.busy} disabled={primary.disabled} onClick={primary.onClick}>{primary.label}</Button>}
    </DialogFooter>
  </>
}

/** Leaves like the X: with the sheet's own exit. */
function CancelButton({ testId }: { testId: string }) {
  const exit = useDialogClose()
  return <Button size="lg" testId={testId} onClick={() => (exit ? exit(close) : close())}>Cancel</Button>
}

/** What the sheet waits for. It takes the focus from the button that is gone now, or Escape would reach nothing. */
export function WaitingLine({ status, testId }: { status: string; testId: string }) {
  const t = useTheme()
  return <div testId={testId} role="status" tabIndex={-1} autoFocus style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 20 }}>
    <Spinner size={14} color={t.textSecondary} />
    <Label color={t.text} size={14} lineHeight={20} style={{ flexGrow: 1, minWidth: 0 }}>{status}</Label>
  </div>
}

/** What went wrong in this step. The way on is the sheet's own button, so the row has none. */
export function SheetProblem({ problem, machine, testId, body }: { problem: Failure | { error: unknown; action: string }; /** Another machine than this computer, where it happened. */ machine?: string; testId: string; body?: string }) {
  return <ProblemRow {...problemProps(describe(problem.error, { action: problem.action, ...(machine ? { machine } : {}) }), {}, testId)} {...(body ? { body } : {})} primary={undefined} secondary={undefined} />
}

/** Under a field: what fits in it, or the page where the person gets it. */
export function FieldHint({ children, page, testId }: { children: string; page?: string; testId: string }) {
  const t = useTheme()
  if (!page) return <Hint>{children}</Hint>
  const open = () => openQuietly(page)
  return <div style={{ display: 'flex' }}>
    <div
      testId={testId} role="link" tabIndex={0} aria-label={children} onClick={open} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') open() }}
      style={{ display: 'flex', alignItems: 'center', gap: 4, minHeight: 24, borderRadius: 6, cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 2 } }}
    >
      <Label color={t.link} size={13} lineHeight={20} style={{ pointerEvents: 'none' }}>{children}</Label>
      <Icon source={N.external} size={12} color={t.link} style={{ pointerEvents: 'none' }} />
    </div>
  </div>
}
