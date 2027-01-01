// The text of a settings page, in one place. Weight belongs to the group's title alone: a row's title is regular, what explains
// it is a step smaller and quieter, and a value nobody changes here sits between the two. The menus use the same steps.
import type { ComponentProps } from 'react'
import { Label, useTheme } from '../ui.tsx'

type Props = Omit<ComponentProps<typeof Label>, 'color' | 'size' | 'lineHeight' | 'weight'> & { color?: string }
/** The widest a line of explanation runs. */
export const DETAIL_WIDTH = 520

export function GroupTitle(props: Props) {
  const t = useTheme()
  return <Label color={t.text} {...props} size={14} lineHeight={20} weight={600} />
}
export function RowTitle(props: Props) {
  const t = useTheme()
  return <Label color={t.text} {...props} size={14} lineHeight={20} />
}
export function RowDetail({ style, ...props }: Props) {
  const t = useTheme()
  return <Label color={t.textTertiary} {...props} size={13} lineHeight={18} style={{ maxWidth: DETAIL_WIDTH, ...style }} />
}
export function RowValue(props: Props) {
  const t = useTheme()
  return <Label color={t.textSecondary} {...props} size={14} lineHeight={20} />
}
