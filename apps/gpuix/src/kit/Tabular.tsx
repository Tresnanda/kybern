// Text whose digits all take the same width, for numbers that stand under each other. The native text layer has no font
// features (`fontVariantNumeric` changes nothing there), so every digit gets a cell of its own; the rest is ordinary text.
import { memo } from 'react'
import { Label } from '../ui.tsx'

/** A digit's cell, in the interface fonts' own tabular width. */
const DIGIT_EM = 0.63
/** The width `count` digits take, for a column that holds them. */
export const digitsWidth = (count: number, size: number) => Math.ceil(count * size * DIGIT_EM)

export const Tabular = memo(function Tabular({ children, color, size = 14, lineHeight }: { children: string; color: string; size?: number; lineHeight: number }) {
  return (
    <div style={{ display: 'flex', flexShrink: 0 }}>
      {children.split(/(\d)/).map((part, i) => (part === '' ? null : /^\d$/.test(part)
        ? <div key={i} style={{ display: 'flex', justifyContent: 'center', width: size * DIGIT_EM, flexShrink: 0 }}><Label color={color} size={size} lineHeight={lineHeight}>{part}</Label></div>
        : <Label key={i} color={color} size={size} lineHeight={lineHeight} style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{part}</Label>))}
    </div>
  )
})
