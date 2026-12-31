import { AppleIcon, ComputerIcon, WindowsNewIcon } from '@hugeicons/core-free-icons'
import { glyph, Icon, ICONS } from '../icons.tsx'
import { toneColor } from '../kit/tone.ts'
import { Label, useTheme } from '../ui.tsx'

const COMPUTER = glyph(ComputerIcon), APPLE = glyph(AppleIcon), WINDOWS = glyph(WindowsNewIcon)

/** Platform marks use known metadata; an unknown host keeps the neutral computer. */
export function MachineSymbol({ os }: { os?: string }) {
  const t = useTheme()
  return <div aria-hidden style={{ display: 'flex', width: 20, height: 20, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
    <Icon source={os === 'linux' ? ICONS.console : os === 'windows' ? WINDOWS : os === 'darwin' || os === 'macos' ? APPLE : COMPUTER} size={14} color={t.iconSecondary} />
  </div>
}

/** A dot and a word, like a machine's state everywhere else in Settings. */
export function SetupStatus({ kind, text }: { kind: 'ready' | 'error' | 'waiting'; text: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
    <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: toneColor(t, kind === 'ready' ? 'success' : kind === 'error' ? 'danger' : 'neutral') }} />
    <Label color={kind === 'error' ? t.red : t.textSecondary} size={13} lineHeight={18}>{text}</Label>
  </div>
}
