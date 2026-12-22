// The line under a part that shows only the first stretch of its data (`UI_DRAW`): what is here, and of how many.
import { leftOut } from '../../../../../packages/kybern-client/src/ui/draw.ts'
import { Label, useTheme } from '../../ui.tsx'
import { CAPTION } from './context.tsx'

export function LeftOut({ shown, total, noun }: { shown: number; total: number; noun: string }) {
  const t = useTheme()
  const text = leftOut(shown, total, noun)
  return text && <Label color={t.textSecondary} size={CAPTION.size} lineHeight={CAPTION.lineHeight}>{text}</Label>
}
