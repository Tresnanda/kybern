// "Kybern tools" in the composer's + menu: what a person can ask the agent to use, each a chip in the message (`toolMentionPart`).
// The daemon writes the ask into the agent's copy (`chips.rs`).
import type { KybernTool } from '../../../../packages/kybern-client/src/userInput.ts'
import { N } from '../nav/glyphs.ts'
import { DOCK_ICONS } from '../dock/icons.ts'

export const TOOLS: readonly { id: KybernTool; label: string; does: string; icon: string }[] = [
  { id: 'computer', label: 'Computer', does: 'Use apps on your computer', icon: N.laptop },
  { id: 'preview', label: 'Preview', does: 'Open a page beside the chat', icon: DOCK_ICONS.preview },
  { id: 'agents', label: 'Agents', does: 'Hand parts of the work to other agents', icon: N.users },
  { id: 'schedule', label: 'Schedule', does: 'Do it later, or on repeat', icon: N.schedules },
  { id: 'tasks', label: 'Tasks', does: 'Add and update tasks', icon: N.tasks },
]

/** A chip's glyph, by the name it carries. */
export const TOOL_ICON: Record<string, string> = Object.fromEntries(TOOLS.map((tool) => [tool.label, tool.icon]))
