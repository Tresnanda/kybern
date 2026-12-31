// The Pull requests page's three sections, "Pull requests", "Actions" (ADE-97) and "Issues" (#217): `PullsBar` switches them in
// the title bar, and `PullsHeader` is the row over a section's list, with whose list it is leading and its buttons trailing.
import { Children, type ReactNode } from 'react'
import { Segmented } from '../kit/Segmented.tsx'
import { row } from '../usage/controls.tsx'
import { setPullsTab, usePullsTab, type PullsTab } from './actions/store.ts'

/** The list column's narrowest width: its filters stay readable and no button runs past its border. */
export const PULLS_LIST_MIN = 368

const SECTIONS = [{ value: 'pulls', label: 'Pull requests' }, { value: 'actions', label: 'Actions' }, { value: 'issues', label: 'Issues' }]

export function PullsBar() {
  const tab = usePullsTab(s => s.tab)
  // The control hugs the start of its row, so a box of its own height lets the bar centre it.
  return <div style={{ display: 'flex' }}><Segmented aria-label="Section" testId="pulls-tab" value={tab} options={SECTIONS} onChange={key => setPullsTab(key as PullsTab)} /></div>
}

export function PullsHeader({ children }: { children: ReactNode }) {
  const [lead, ...rest] = Children.toArray(children)
  return <div style={{ ...row, height: 46, flexShrink: 0, paddingLeft: 12, paddingRight: 12, paddingTop: 10 }}>
    <div style={{ ...row, flexShrink: 1, minWidth: 0 }}>{lead}</div>
    <div style={{ flexGrow: 1, minWidth: 6 }} />
    {rest}
  </div>
}
