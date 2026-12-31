// Whether the thread sidebar shows, and the width it and the rail leave the page.
import { useNav } from '../nav/store.ts'
import { useApp } from '../state.ts'
import { FRAME_INSET, RAIL, useSidebarWidth, useWindowWidth } from './layout.ts'

/** The thread list belongs to Home; every other page has the window beside the rail to itself. */
export function usePanelOpen(): boolean {
  const home = useNav((s) => s.page === 'home')
  const open = useApp((s) => s.sidebarOpen)
  return home && open
}

/** The width of the column beside the rail and the sidebar; 0 before the window is measured. */
export function useContentWidth(): number {
  const windowWidth = useWindowWidth()
  const sidebarWidth = useSidebarWidth()
  const open = usePanelOpen()
  return Math.max(0, windowWidth - RAIL - FRAME_INSET - (open ? sidebarWidth : 0))
}
