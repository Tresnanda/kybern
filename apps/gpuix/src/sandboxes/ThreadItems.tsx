// The sandbox part of a thread's menu, the same on the page's rows, in the thread list and in an open thread.
import { canDeleteSandbox, canSleepSandbox, deleteSandboxLabel } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { N } from '../nav/glyphs.ts'
import { MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { askDeleteSandbox, checkOutHere, sleepSandbox } from './actions.ts'

/** `lead`: a separator above, for a menu that has other items. Nothing for a thread without a sandbox. */
export function SandboxMenuItems({ thread, lead = false }: { thread: Thread; lead?: boolean }) {
  const sandbox = thread.sandbox
  if (!sandbox || thread.status === 'archived') return null
  return <>
    {lead && <MenuSeparator />}
    {canSleepSandbox(sandbox) && <MenuItem id="sandbox-sleep" testId="sandbox-menu-sleep" icon={N.moon} label="Sleep now" onSelect={() => void sleepSandbox(thread)} />}
    <MenuItem id="sandbox-check-out" testId="sandbox-menu-check-out" icon={N.worktree} label="Check out branch" onSelect={() => void checkOutHere(thread)} />
    {canDeleteSandbox(sandbox) && <MenuSeparator />}
    {canDeleteSandbox(sandbox) && <MenuItem id="sandbox-delete" testId="sandbox-menu-delete" icon={N.trash} label={deleteSandboxLabel(sandbox)} destructive onSelect={() => void askDeleteSandbox(thread)} />}
  </>
}
