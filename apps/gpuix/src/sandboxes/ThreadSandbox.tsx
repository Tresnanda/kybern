// Where a sandbox thread runs, said quietly: a pill with its name in the title bar, and the same
// with its state in the composer's footer. A sandbox that couldn't start is `Failed.tsx`.
import { sandboxLabel, sandboxSentence, sandboxStateWord } from '../../../../packages/kybern-client/src/sandboxes.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { useLoopVisibility } from '../native/loop-visibility.ts'
import { muted, Tip } from '../nav/overlay.tsx'
import { TEXT } from '../transcript/kit.tsx'
import { Shimmer } from '../transcript/motion.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { hasDesktop } from '../remote/store.ts'
import { openTab } from '../tabs/open.ts'
import { ServiceTile } from './ServiceTile.tsx'

const said = (thread: Thread) => ({ name: sandboxLabel(thread.sandbox!), word: sandboxStateWord(thread.sandbox!), sentence: sandboxSentence(thread.sandbox!) })

export function SandboxPill({ thread, testId }: { thread: Thread; testId?: string }) {
  const t = useTheme()
  if (!thread.sandbox) return null
  const { name, sentence } = said(thread)
  // The sandbox has a screen: its name opens it.
  const open = hasDesktop(thread) ? () => { openTab(thread.id, { kind: 'desktop' }) } : undefined
  return <Tip label={open ? 'Open desktop' : sentence} side="bottom">
    <div testId={testId} aria-label={sentence}
      {...(open ? { role: 'button' as const, tabIndex: 0, onClick: open, onKeyDown: (event: { key?: string }) => { if (event.key === 'enter' || event.key === 'space') open() } } : {})}
      style={{ display: 'flex', alignItems: 'center', gap: 5, height: 20, paddingLeft: 3, paddingRight: 7, borderRadius: 10, flexShrink: 0, backgroundColor: ink(t, 0.06), ...(open ? { cursor: 'pointer' as const, hover: { backgroundColor: ink(t, 0.12) }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 0 } } : {}) }}>
      <ServiceTile service={thread.sandbox.service} size={14} />
      <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} truncate style={{ pointerEvents: 'none', maxWidth: 160 }}>{name}</Label>
    </div>
  </Tip>
}

export function ThreadSandbox({ thread, testId }: { thread: Thread; testId?: string }) {
  const t = useTheme()
  if (!thread.sandbox) return null
  const { name, word, sentence } = said(thread)
  return <div testId={testId} aria-label={sentence} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0, paddingLeft: 4, paddingRight: 4 }}>
    <ServiceTile service={thread.sandbox.service} size={14} />
    <Label color={muted(t, 0.72)} size={12} lineHeight={16} truncate style={{ pointerEvents: 'none' }}>{word ? `${name} · ${word}` : name}</Label>
  </div>
}

/** The one live line under a message while its sandbox starts or wakes. No clock: how long it has been isn't what matters. */
export function SandboxLine({ text }: { text: string }) {
  const t = useTheme()
  const loop = useLoopVisibility()
  return <div ref={loop.ref} testId="sandbox-line" role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: -2 }}>
    <div style={{ display: 'flex', width: 16, justifyContent: 'center' }}><MatrixLoader alpha={0.7} /></div>
    <Shimmer text={text} color={t.textSecondary} lineHeight={TEXT.lineHeight} />
  </div>
}
