// One Kybern UI node → its kit renderer. Nodes keep their object identity while unchanged (the runtime shares
// structure between commits), so `UiNodeView` is memoised on the node reference: a streaming update redraws only the
// nodes that changed and their ancestors. Unknown elements draw their children in place; a failed part is one quiet
// problem row; text between elements is a paragraph.
import { memo, type ComponentType } from 'react'
import type { UiElement, UiNode, UiNodeError } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { ProblemRow } from '../../kit/Problem.tsx'
import { useTheme } from '../../ui.tsx'
import { TEXT_SIZE, UI_FONT } from './context.tsx'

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
  return <text style={{ color: t.text, fontSize: TEXT_SIZE.md.size, lineHeight: TEXT_SIZE.md.lineHeight, fontFamily: UI_FONT, userSelect: 'text', minWidth: 0 }}>{text.trim()}</text>
}

function NodeProblem({ node }: { node: UiNodeError }) {
  return <ProblemRow flush tone="warning" title={node.message} {...(node.detail ? { detail: node.detail } : {})} testId={`ui-error-${node.id}`} />
}
