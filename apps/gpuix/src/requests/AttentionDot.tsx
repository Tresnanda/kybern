// The small amber dot that marks something waiting on the reader (an approval, a held message), in the 14 px slot a glyph would take.
import { useTheme } from '../ui.tsx'

/** The amber of a thing waiting on the reader. */
export const useAttentionColor = () => (useTheme().variant === 'dark' ? '#fcd34d' : '#d97706')

export function AttentionDot({ size = 14 }: { size?: number }) {
  const color = useAttentionColor()
  return (
    <div style={{ display: 'flex', width: size, height: size, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <div testId="attention-dot" style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
    </div>
  )
}
