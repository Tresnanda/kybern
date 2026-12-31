import { useLayoutEffect } from 'react'

// Which menus, sheets, dialogs and full-window viewers are over the page. A file drag reports the elements under the pointer by
// their bounds alone (`native/README.md`, "File drag hover"), so what covers the page has to say so itself.
const covers = new Set<object>()

/** While `on`, dropped files don't reach the page behind this layer. */
export function useCoversPage(on = true) {
  useLayoutEffect(() => {
    if (!on) return
    const layer = {}
    covers.add(layer)
    return () => { covers.delete(layer) }
  }, [on])
}

export const pageCovered = () => covers.size > 0
