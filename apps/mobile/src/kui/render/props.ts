// Mirrors apps/gpuix/src/ui/render/props.ts. Prop readers for Kybern UI renderers. The agent's props are plain data of any shape: a reader returns the value when
// it has the right type (and, for a choice, one of the allowed words), else the component's default. An unknown prop is
// never read, so it is ignored. Nothing here throws.
import { isHandlerRef, type UiElement, type UiJson, type UiNode, type UiProp } from '../../../../../packages/kybern-client/src/ui/contract.ts'

type Props = UiElement['props']

export function str(props: Props, key: string, fallback: string): string
export function str(props: Props, key: string): string | undefined
export function str(props: Props, key: string, fallback?: string): string | undefined {
  const value = props[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return fallback
}

/** One of `allowed`, else `fallback`. */
export function oneOf<T extends string>(props: Props, key: string, allowed: readonly T[], fallback: T): T {
  const value = props[key]
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

export function num(props: Props, key: string, fallback: number): number
export function num(props: Props, key: string): number | undefined
export function num(props: Props, key: string, fallback?: number): number | undefined {
  const value = props[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return fallback
}

/** A bare attribute (`open`) is `true`; `"false"` reads as false. */
export function bool(props: Props, key: string, fallback = false): boolean {
  const value = props[key]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

export function handler(props: Props, key: string): string | undefined {
  const value = props[key]
  return isHandlerRef(value) ? value.$handler : undefined
}

export function json(props: Props, key: string): UiJson | undefined {
  const value: UiProp | undefined = props[key]
  return value === undefined || isHandlerRef(value) ? undefined : value
}

export type Row = Record<string, UiJson>
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)

/** An array of plain objects (chart data, table rows); anything else in it is dropped. */
export function rows(props: Props, key: string): Row[] {
  const value = props[key]
  return Array.isArray(value) ? value.filter(isRow) : []
}

/** `"a"` or `["a", "b"]` as a list of strings. */
export function keys(props: Props, key: string): string[] {
  const value = props[key]
  if (typeof value === 'string') return value ? [value] : []
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** `["Metric", "Imperial"]` or `[{ label, value }]`: options of a choice control. */
export type Option = { label: string; value: UiJson; key: string; detail?: string }
/** At most `limit` of them (`UI_DRAW`); `optionCount` says how many the block gave. */
export const optionCount = (props: Props, key = 'options') => { const value = props[key]; return Array.isArray(value) ? value.length : 0 }
export function options(props: Props, limit: number, key = 'options'): Option[] {
  const value = props[key]
  if (!Array.isArray(value)) return []
  return value.slice(0, limit).flatMap((item, i): Option[] => {
    if (typeof item === 'string' || typeof item === 'number') return [{ label: String(item), value: item, key: String(item) }]
    if (isRow(item)) {
      const label = typeof item.label === 'string' ? item.label : typeof item.title === 'string' ? item.title : typeof item.value === 'string' ? item.value : null
      if (label === null) return []
      const v = item.value !== undefined ? item.value : label
      return [{ label, value: v, key: typeof v === 'string' || typeof v === 'number' ? String(v) : `${i}`, ...(typeof item.hint === 'string' ? { detail: item.hint } : typeof item.detail === 'string' ? { detail: item.detail } : typeof item.description === 'string' ? { detail: item.description } : {}) }]
    }
    return []
  })
}

/** The concatenated text of a subtree (a `Text`'s children, a `Code` body, a `Kbd` label). */
export function textOf(children: readonly UiNode[]): string {
  let out = ''
  for (const child of children) {
    if (child.kind === 'text') out += child.text
    else if (child.kind === 'element') out += textOf(child.children)
  }
  return out
}

/** True when every child is text (no nested elements): such a node renders as one label. */
export const onlyText = (children: readonly UiNode[]) => children.every(child => child.kind === 'text')

/** A value for a cell or a stat: numbers keep their grouping; objects read as JSON. */
export function display(value: UiJson | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 2 })
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return JSON.stringify(value)
}
