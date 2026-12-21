// Mirrors apps/gpuix/src/ui/fence.ts (keep the two in step). Top-level ```ui fences in a reply's Markdown, as it streams. The same rule `markdownParts` uses for the settled answer
// (a fence opened at most three spaces in; its language is the first word after the marker), so a block keeps its index,
// and with it its session, when the live row becomes the settled answer.
import { UI_FENCE } from '../../../../packages/kybern-client/src/ui/contract.ts'

export type FenceSegment =
  | { kind: 'text'; text: string }
  /** `complete`: the closing marker has arrived. `index`: the block's place among the reply's ui fences. */
  | { kind: 'ui'; source: string; complete: boolean; index: number }

const MARKER = /^ {0,3}(`{3,}|~{3,})(.*)$/

export const hasUiFence = (text: string) => text.includes('```ui') || text.includes('~~~ui')

export function splitUiFences(text: string): FenceSegment[] {
  if (!hasUiFence(text)) return [{ kind: 'text', text }]
  const out: FenceSegment[] = []
  const lines = text.split('\n')
  let prose: string[] = [], body: string[] = []
  let fence: { marker: string; ui: boolean } | null = null
  let index = 0
  const flush = () => { if (prose.length) { const joined = prose.join('\n'); if (joined.trim()) out.push({ kind: 'text', text: joined }) } prose = [] }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const last = i === lines.length - 1
    const marker = MARKER.exec(line)
    if (fence) {
      const closes = marker && marker[1]![0] === fence.marker[0] && marker[1]!.length >= fence.marker.length && !marker[2]!.trim()
      if (fence.ui) {
        if (closes) { out.push({ kind: 'ui', source: body.join('\n'), complete: true, index: index++ }); body = []; fence = null }
        else body.push(line)
      } else {
        prose.push(line)
        if (closes) fence = null
      }
      continue
    }
    if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      const language = marker[2]!.trim().split(/\s+/)[0] ?? ''
      // The opening line counts once it is whole: `ui` with nothing after it yet could still become `uiux`.
      if (language === UI_FENCE && !last) { flush(); fence = { marker: marker[1]!, ui: true }; continue }
      fence = { marker: marker[1]!, ui: false }
    }
    prose.push(line)
  }
  if (fence?.ui) out.push({ kind: 'ui', source: body.join('\n'), complete: false, index: index++ })
  flush()
  return out
}
