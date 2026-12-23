// One Kybern UI node → its kit renderer. Nodes keep their object identity while unchanged (the runtime shares
// structure between commits), so `UiNodeView` is memoised on the node reference: a streaming update redraws only the
// nodes that changed and their ancestors. Unknown elements draw their children in place; a failed part is one quiet
// problem row; text between elements is a paragraph.
import { memo, type ComponentType } from 'react'
import type { UiElement, UiNode, UiNodeError } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { useDetails } from '../../kit/Problem.tsx'
import { N } from '../../nav/glyphs.ts'
import { Label, useTheme } from '../../ui.tsx'
import { TEXT_SIZE, UI_FONT } from './context.tsx'
import { measureOf } from './fit.ts'
import { Surface, tintFill, useInset } from './surface.tsx'
import { inkColor } from './tones.ts'

export type UiComponent = ComponentType<{ node: UiElement }>
const REGISTRY = new Map<string, UiComponent>()

/** Called once by `render/index.ts` with every catalog renderer. */
export function registerUiComponents(entries: Record<string, UiComponent>) {
  for (const [name, component] of Object.entries(entries)) REGISTRY.set(name, component)
}
export const knownUiComponent = (type: string) => REGISTRY.has(type)

export const UiNodeView = memo(function UiNodeView({ node }: { node: UiNode }) {
  if (node.kind === 'text') return node.text.trim() ? <Paragraph text={node.text} /> : null
  if (node.kind === 'error') return <NodeProblem node={node} />
  const Component = REGISTRY.get(node.type)
  // A misspelt wrapper loses nothing: its children take its place.
  return Component ? <Component node={node} /> : <UiChildren nodes={node.children} />
})

export function UiChildren({ nodes }: { nodes: readonly UiNode[] }) {
  return <>{nodes.map(node => <UiNodeView key={node.id} node={node} />)}</>
}

/** Text between elements: the reply's own prose size, selectable. */
function Paragraph({ text }: { text: string }) {
  const t = useTheme()
  return <text style={{ color: t.text, fontSize: TEXT_SIZE.md.size, lineHeight: TEXT_SIZE.md.lineHeight, fontFamily: UI_FONT, userSelect: 'text', minWidth: 0, maxWidth: measureOf(text.trim(), TEXT_SIZE.md.size) }}>{text.trim()}</text>
}

/** A part that failed, set like a warning `Callout`: the block's own surface, flat inside another. */
function NodeProblem({ node }: { node: UiNodeError }) {
  const t = useTheme()
  const inset = useInset()
  const testId = `ui-error-${node.id}`
  const details = useDetails(node.detail, testId)
  const color = inkColor(t, 'warning')
  const row = <div role="alert" testId={inset ? testId : undefined} style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
    <svg source={N.alert} style={{ width: 16, height: 16, marginTop: 3, flexShrink: 0, color }} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>
      <Label color={t.text} size={TEXT_SIZE.md.size} lineHeight={TEXT_SIZE.md.lineHeight} style={{ whiteSpace: 'normal' }}>{node.message}</Label>
      {details.toggle && <div style={{ display: 'flex', flexDirection: 'row', marginLeft: -8 }}>{details.toggle}</div>}
      {details.box}
    </div>
  </div>
  return inset ? row : <Surface testId={testId} fill={tintFill(t, color)} edge={color} padded style={{ paddingTop: 10, paddingBottom: 10 }}>{row}</Surface>
}
