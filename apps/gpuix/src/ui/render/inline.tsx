// Text with small marks in it: a sentence holding a `Badge`, a `Kbd`, an `Icon` or inline `Code`. With only code and weight it is
// one native Markdown paragraph (it wraps and selects as prose). With a mark native text cannot hold, its words are laid out
// one by one so the line still breaks between words, not around whole runs.
import { useMemo, type ReactNode } from 'react'
import type { UiElement, UiNode } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { cachedMarkdownTheme } from '../../transcript/kit.tsx'
import { FONT_MONO } from '../../theme.ts'
import { Label, useTheme } from '../../ui.tsx'
import { TEXT_SIZE, UI_FONT } from './context.tsx'
import { UiNodeView } from './Node.tsx'
import { bool, str, textOf } from './props.ts'

/** Parts that sit in a line of text. */
export const INLINE = new Set(['Badge', 'Kbd', 'Icon'])
/** One line of code, which a sentence can hold. */
export const isInlineCode = (node: UiNode) => node.kind === 'element' && node.type === 'Code' && !textOf(node.children).trim().includes('\n') && !str(node.props, 'code')?.includes('\n')

export interface InlineStyle { color: string; size: number; lineHeight: number; weight: number }

const escape = (text: string) => text.replace(/[\\`*_{}[\]<>()#+\-.!|~]/g, c => `\\${c}`)
/** The run as Markdown when it holds only text, code and weight; null otherwise. */
export function markdownOf(nodes: readonly UiNode[]): string | null {
  let out = ''
  for (const node of nodes) {
    if (node.kind === 'text') { out += escape(node.text.replace(/\s+/g, ' ')); continue }
    if (node.kind === 'error') return null
    const text = textOf(node.children).trim()
    if (node.type === 'Code' && !text.includes('\n')) out += text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``
    else if (node.type === 'Text' && ['medium', 'semibold', 'bold'].includes(str(node.props, 'weight', '')) && !bool(node.props, 'muted') && text) out += `**${escape(text)}**`
    else return null
  }
  return out.trim()
}

function InlineCode({ text }: { text: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', paddingLeft: 5, paddingRight: 5, borderRadius: 5, backgroundColor: t.codeSurface }}><Label color={t.text} size={12} lineHeight={20} font={FONT_MONO}>{text}</Label></div>
}

export function InlineRun({ nodes, style }: { nodes: readonly UiNode[]; style?: InlineStyle }) {
  const t = useTheme()
  const markdown = useMemo(() => markdownOf(nodes), [nodes])
  if (markdown !== null && (!style || style.size === TEXT_SIZE.md.size)) return <markdown source={markdown} theme={cachedMarkdownTheme(t)} style={{ color: style?.color ?? t.text, userSelect: 'text' }} />
  const look = style ?? { color: t.text, size: TEXT_SIZE.md.size, lineHeight: TEXT_SIZE.md.lineHeight, weight: 400 }
  const parts: ReactNode[] = []
  const space = Math.round(look.size * 0.28)
  nodes.forEach((node, i) => {
    const next = nodes[i + 1]
    if (node.kind !== 'text') {
      const gap = next?.kind === 'text' ? /^\s/.test(next.text) : !!next
      parts.push(<div key={node.id} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: look.lineHeight, flexShrink: 0, marginRight: gap ? space + 1 : 0 }}>{isInlineCode(node) ? <InlineCode text={textOf((node as UiElement).children).trim()} /> : <UiNodeView node={node} />}</div>)
      return
    }
    for (const [w, word] of [...node.text.matchAll(/\S+\s*/g)].entries()) {
      const text = word[0].trimEnd(), gap = text.length < word[0].length
      parts.push(<text key={`${node.id}:${w}`} style={{ color: look.color, fontSize: look.size, lineHeight: look.lineHeight, fontWeight: look.weight, fontFamily: UI_FONT, userSelect: 'text', whiteSpace: 'nowrap', flexShrink: 0, marginRight: gap ? space : 0 }}>{text}</text>)
    }
  })
  return <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', minWidth: 0 }}>{parts}</div>
}
