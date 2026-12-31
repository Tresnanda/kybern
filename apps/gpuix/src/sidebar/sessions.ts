import { isFreeChatProject } from '../../../../packages/kybern-client/src/types.ts'
import { setNav } from '../nav/store.ts'
import { getState } from '../state.ts'

/** Resume session, scoped to the project on screen. */
export function openSessions() {
  const state = getState()
  const thread = state.selectedId ? state.threads.find((t) => t.id === state.selectedId) : undefined
  const projectId = state.selectedId ? (thread && !isFreeChatProject(thread.project_id) ? thread.project_id : null) : (state.draft.projectId ?? null)
  setNav({ sessions: { projectId } })
}
