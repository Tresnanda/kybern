// Opening Settings at a section (#309): a link names a stable section id (`<Section id="compaction">`), not a position,
// because what sits above it comes and goes (the daemon's update row, OMP's project overrides, the Coordinator's tools). The id is held until that
// Section mounts in the page's list; its header then asks GPUIX to scroll it to the top (`scrollIntoView` resolves the
// header's item index in the list at that moment) and the section's card is tinted once, briefly.
// Search lands the same way on a section or on one row, by the title it shows (`searchIndex.ts`).
import type { PublicInstance } from '@gpuix/react'
import { createContext, useEffect, useState, useSyncExternalStore, type RefObject } from 'react'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { listScrollTop } from '../native/listScroll.ts'

/** Sections a link may open. Add an id here and on its `<Section>`. */
export type SettingsSectionId = 'compaction' | 'acp-agents' | 'mcp-servers'

/** How long the landing tint stays up, its 0.2 s fade-in included; the fade-out adds 0.4 s. */
export const LANDING_HOLD_MS = 700

/** A section's id, or the title of a section or a row. */
export type SettingsTarget = SettingsSectionId | (string & {})

let target: SettingsTarget | null = null
let landed: { section: SettingsTarget; at: number } | null = null
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** The section the next Settings page should land on; `null` forgets a link that never landed. */
export function aimAt(section: SettingsTarget | null) {
  if (target === section) return
  target = section
  notify()
}

export const pendingSection = () => target

/** Whether the page is being opened at one of these rows, which then have to be shown (`More`). */
export const useAimedAtOneOf = (titles: readonly string[]) => useSyncExternalStore(subscribe, () => target !== null && titles.includes(target))

/** The section or row the page is being opened at, while nothing has landed on it: a page whose row is in a sheet opens the sheet. */
export const useAimed = () => useSyncExternalStore(subscribe, pendingSection)

/** Where a row sits: the block of the list to scroll to, and the card's own tint. `Section` provides it for each of its rows. */
export const RowPlace = createContext<{ reveal: () => void; light: (on: boolean) => void } | null>(null)

/** The Settings page's list, for a landing section to know when GPUIX has built it. */
export const SettingsList = createContext<RefObject<PublicInstance | null> | null>(null)

/**
 * An element beside the Settings page's list, for a page's dialogs (`createPortal`). A dialog mounted in the list is a row
 * of it: a field focused inside asks the list to scroll that row into view, which moved the page behind the dialog.
 */
export const SettingsLayer = createContext<PublicInstance | null>(null)

type ListNative = { getListScrollTop?: (id: number) => number[] | null }

/**
 * Scroll `header` (a direct child of the list) to the top. GPUIX resolves the item from the list it built in the last
 * frame, so a list that just mounted drops the request: ask again each frame until the list reports that it moved, at
 * most a second (a person scrolling meanwhile also counts as moved).
 */
export function revealHeader(renderer: object, list: RefObject<PublicInstance | null> | null, header: RefObject<PublicInstance | null>) {
  const native = renderer as ListNative
  let tries = 0
  const attempt = () => {
    const node = header.current
    const listId = list?.current?.id
    if (!node) return
    const top = listId != null ? listScrollTop(renderer, listId) : null
    if (top && (top[0] !== 0 || top[1] !== 0)) return
    if (top || !native.getListScrollTop) node.scrollIntoView?.()
    if (++tries < 60) setTimeout(attempt, 16)
  }
  attempt()
}

/** The section's header mounted: scroll to it once, and tint it unless Reduce Motion is on. */
export function land(section: SettingsTarget, scroll: () => void) {
  if (target !== section) return
  target = null
  scroll()
  if (!REDUCED_MOTION && PATCHED_NATIVE) landed = { section, at: Date.now() }
  notify()
}

/** Whether the section or row with one of these names is being landed on, by which name, and whether its tint is up. */
export function useLanding(...names: (SettingsTarget | undefined)[]) {
  const mine = (name: SettingsTarget | null | undefined) => !!name && names.includes(name)
  const state = useSyncExternalStore(subscribe, () => (mine(target) ? target : mine(landed?.section) ? landed!.at : null))
  const [lit, setLit] = useState(false)
  useEffect(() => {
    if (typeof state !== 'number') return
    setLit(true)
    const timer = setTimeout(() => { setLit(false); if (landed?.at === state) landed = null }, LANDING_HOLD_MS)
    return () => clearTimeout(timer)
  }, [state])
  return { aimed: typeof state === 'string' ? state : null, lit }
}
