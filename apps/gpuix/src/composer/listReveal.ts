// Keeping the row the arrow keys moved to in view, for a `<virtual-list>` whose row heights are known: the native list lays out
// only what is near its viewport, so the picker says where to scroll. Shared by the model picker and the Run on picker.
export interface RevealInput {
  /** The item to show. Item 0 is the list's top padding. */
  item: number
  /** The items in view, as the native list last reported them. */
  visible: { first: number; last: number }
  height: (item: number) => number
  isHeader: (item: number) => boolean
  listHeight: number
  /** Room to leave under a row that is brought up from below, so the edge shows that more follows. */
  below?: number
}

/** Where to scroll (`scrollToItem`), or null while the item is in view. */
export function revealItem({ item, visible, height, isHeader, listHeight, below = 0 }: RevealInput): { index: number; offset?: number } | null {
  if (item > visible.first && item < visible.last - 1) return null
  // Upward: the row at the top, with its section header when it is the section's first row.
  if (item <= visible.first) return { index: item - 1 === 0 || isHeader(item - 1) ? item - 1 : item }
  // Downward: the row's bottom edge on the list's bottom edge.
  let target = height(item) + below - listHeight
  for (let index = 0; index < item; index++) target += height(index)
  let index = 0
  while (index < item && target >= height(index)) target -= height(index++)
  return { index, offset: Math.max(0, target) }
}
