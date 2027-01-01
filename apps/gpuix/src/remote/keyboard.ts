// Shortcuts while a person uses a remote screen. Off macOS the app's are Ctrl and a key, and so are those of the machine there, so they
// go there, as in a terminal. Ctrl+1–9 and Ctrl+Tab stay the app's: the way out without a mouse.
// So does Ctrl+. while an agent uses the screen. On a Mac ⌘ is the app's, and Ctrl
// was never taken. A floating web view hands the app's shortcuts back (`preview/Preview.tsx`), so they come by here too.
import type { EventPayload } from '@gpuix/react'
import { isMacKeys } from '../platform/keys.ts'
import { streamWithKeyboard, type Stream } from './stream/stream.ts'

/** Whether this shortcut went to the screen that has the keyboard. */
export function takesShortcut(event: Pick<EventPayload, 'key' | 'modifiers'>, stream: Stream | null = streamWithKeyboard()): boolean {
  const { key, modifiers } = event
  if (isMacKeys() || !stream || !key || !modifiers?.ctrl || /^[1-9]$/.test(key) || key === 'tab') return false
  const { phase, mine, agent } = stream.view
  // Takes the screen from the agent or gives it back (`ControlPill.tsx`).
  if (key === '.' && agent) return false
  if (phase !== 'live' || (agent && !mine)) return false
  stream.press(NAMES[key] ?? key, modifiers)
  return true
}
const NAMES: Record<string, string> = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', space: ' ', enter: 'Enter', escape: 'Escape' }
