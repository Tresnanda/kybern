import type { EventPayload } from '@gpuix/react'

/**
 * Lets a file drag drop after typing. GPUI hovers nothing while the keyboard was the last input, and a drag from another app
 * doesn't count as the pointer: a file dragged in right after a message was typed would show where it lands and then be ignored.
 * A pointer move where the drag came in ends that. Call it from `onFileDragChange`.
 */
export function wakePointer(renderer: unknown, event: EventPayload) {
  if (!event.hovered || event.x === undefined || event.y === undefined) return
  ;(renderer as { simulateMouseMove?(x: number, y: number, pressedButton: number): void }).simulateMouseMove?.(event.x, event.y, 0)
}
