// Numbers that change in place. GPUIX text has no `font-variant-numeric`, and Inter's 1 is a third narrower than its 4, so a
// ticking clock set as one string shivers. `Figures` gives every digit a cell of the widest one, as `tabular-nums` would. It is
// for read-only labels that update (a clock, a slider's value, a chart's readout): a selectable number stays one text run, so
// copying it copies the number.
import { FONT_UI } from '../../theme.ts'
import { Label } from '../../ui.tsx'

/** The widest digit's advance in em: SF's tabular figure on macOS, Inter's 4 elsewhere (its heavier weights run wider). Set large, digits
 *  sit closer: the air that keeps small ones apart reads as gaps. */
const cellOf = (size: number, weight: number) => (size >= 28 ? 0.62 : process.platform === 'darwin' ? 0.632 : weight >= 600 ? 0.665 : 0.648)

export function Figures({ text, color, size, lineHeight, weight = 400, testId }: { text: string; color: string; size: number; lineHeight: number; weight?: number; testId?: string }) {
  const cell = cellOf(size, weight) * size
  const parts: { text: string; digit: boolean }[] = []
  for (const ch of text) {
    const digit = ch >= '0' && ch <= '9'
    const last = parts[parts.length - 1]
    if (digit || !last || last.digit) parts.push({ text: ch, digit }); else last.text += ch
  }
  const label = (value: string) => <Label color={color} size={size} lineHeight={lineHeight} weight={weight} font={FONT_UI} style={{ whiteSpace: 'nowrap' }}>{value}</Label>
  return <div testId={testId} aria-label={text} style={{ display: 'flex', flexDirection: 'row', flexShrink: 0 }}>
    {parts.map((part, i) => part.digit
      ? <div key={i} style={{ display: 'flex', flexDirection: 'row', justifyContent: 'center', width: cell, flexShrink: 0 }}>{label(part.text)}</div>
      : <div key={i} style={{ display: 'flex', flexShrink: 0 }}>{label(part.text.replace(/^ | $/g, ' '))}</div>)}
  </div>
}

/** A figure split from its unit: "29.2 min" reads as the number first. Anything else is one run. */
export function splitUnit(value: string): [string, string] | null {
  const m = /^([-+−]?[$€£¥]?\d[\d,.: ]*)\s?(%|[a-zA-Z°µ][a-zA-Z°µ/²³]{0,9})$/.exec(value.trim())
  // A percent or degree sign belongs to its figure, and so does a magnitude: $7.3M, 812K.
  return m && !/^([%°]|(K|M|B|bn)$)/.test(m[2]!) ? [m[1]!.trim(), m[2]!] : null
}
