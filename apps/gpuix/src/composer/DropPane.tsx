import { useGpuixRequired, type EventPayload } from '@gpuix/react'
import { useState, useSyncExternalStore, useEffect, type ReactNode } from 'react'
import { EASE } from '../motion/tokens.ts'
import { DropSurface } from '../motion/DropSurface.tsx'
import { Presence } from '../motion/Presence.tsx'
import { wakePointer } from '../native/fileDrag.ts'
import { useWebOcclusion } from '../native/web-occlusion.ts'
import { pageCovered } from '../shell/pageCover.ts'
import { useTheme } from '../ui.tsx'
import { alpha } from '../transcript/kit.tsx'
import { G } from './glyphs.ts'
import { createDropZone, DropZoneContext, type DropZone } from './dropZone.ts'

/**
 * A pane that takes files anywhere: they go to its composer, as if dropped on it. The drag's state stays out of React
 * (`dropZone.ts`), so entering and leaving renders the overlay alone, never the transcript in `children`.
 *
 * `off`: the pane shows something that takes drops itself, or nothing that could. `opensChat`: the chat isn't mounted yet, but
 * its thread can be written to. `onTake` runs first (it brings the chat to the front).
 */
export function DropPane({ threadId, off = false, opensChat = false, onTake, children }: { threadId?: string | null; off?: boolean; opensChat?: boolean; onTake?: () => void; children: ReactNode }) {
  const renderer = useGpuixRequired(), [zone] = useState(createDropZone)
  useEffect(() => () => zone.forget(), [zone, threadId])
  const takes = () => !off && !pageCovered() && (zone.ready() || opensChat)
  const drop = (event: { paths?: string[] }) => {
    zone.setOver(false)
    if (!event.paths?.length || !takes()) return
    onTake?.()
    zone.drop(event.paths)
  }
  const drag = (event: EventPayload) => {
    const over = !!event.hovered && takes()
    if (over) wakePointer(renderer, event)
    zone.setOver(over)
  }
  return (
    <div testId="drop-pane" onFileDragChange={drag} onFileDrop={drop} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, position: 'relative' }}>
      <DropZoneContext.Provider value={zone}>{children}</DropZoneContext.Provider>
      <Overlay zone={zone} onDrop={drop} />
    </div>
  )
}

const COVER = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const

/** It is there on the frame the files arrive, and fades as they leave or drop. */
function Overlay({ zone, onDrop }: { zone: DropZone; onDrop: (event: { paths?: string[] }) => void }) {
  const over = useSyncExternalStore(zone.subscribe, zone.over)
  return (
    <Presence show={over} exit={{ to: { opacity: 0 }, duration: 0.12, ease: EASE.out }} style={{ ...COVER, ...(over ? {} : { pointerEvents: 'none' }) }}>
      <Cover onDrop={onDrop} />
    </Presence>
  )
}

/** Over everything in the pane, so a button or a page under the pointer can't take the drop instead. */
function Cover({ onDrop }: { onDrop: (event: { paths?: string[] }) => void }) {
  const t = useTheme()
  const web = useWebOcclusion(undefined, 0, 0, true)
  return (
    <div testId={web.id} onFileDrop={onDrop} style={{ ...COVER, pointerEvents: 'auto', backgroundColor: alpha(t.surface, .22) }}>
      <DropSurface testId="drop-files" icon={G.paperclip} label="Drop to attach" style={{ left: 8, right: 8, top: 8, bottom: 8 }} />
    </div>
  )
}
