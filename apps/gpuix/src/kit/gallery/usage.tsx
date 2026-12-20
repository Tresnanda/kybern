// The Usage page's report and the context meter's popover on fixture data (`src/usage/fixtures.ts`).
// `KIT_SECTION=usage` with `USAGE_FIXTURE=<normal|large-month|mixed|partial|subagents|all-time|empty>`;
// `KIT_SECTION=usage-context` shows every context state side by side. `bun scripts/usage-shots.ts <out>` captures them.
import type { ComponentType } from 'react'
import { useTheme } from '../../ui.tsx'
import { Button } from '../Button.tsx'
import { Segmented } from '../Segmented.tsx'
import { N } from '../../nav/glyphs.ts'
import { column, row } from '../../usage/controls.tsx'
import { usageReportSections } from '../../usage/UsageReport.tsx'
import { CONTEXTS, KNOWN_PLANS, REPORTS } from '../../usage/fixtures.ts'
import { UsagePopover } from '../../composer/StatusGlyph.tsx'
import { popoverStyle } from '../../composer/Menu.tsx'

const PERIOD = { '7': 'Last 7 days', '30': 'Last 30 days', all: 'All time' } as const

function UsageReportSection() {
  const fixture = process.env.USAGE_FIXTURE ?? 'normal'
  const view = REPORTS[fixture] ?? REPORTS.normal!
  const sections = [
    { key: 'toolbar', content: <div style={{ ...row, justifyContent: 'space-between', gap: 16 }}>
      <Button chevron>{PERIOD[view.period]}</Button>
      <Segmented aria-label="Group by" value={view.group} options={[{ value: 'provider', label: 'Agent' }, { value: 'model', label: 'Model' }, { value: 'day', label: 'Day' }, { value: 'thread', label: 'Thread' }]} onChange={() => {}} />
      <Button variant="ghost" icon={N.refresh} label="Refresh">Refresh</Button>
    </div> },
    ...usageReportSections(view, { salt: 0, grow: false, instant: true, pane: false }, () => {}, KNOWN_PLANS[fixture] ?? {}),
  ]
  // The page's own layout (`UsagePage`), without the virtual list, so the whole report is on screen.
  return <div testId="usage-gallery" style={{ ...column, width: '100%' }}>{sections.map(({ key, content }) => <div key={key} style={{ ...row, width: '100%', justifyContent: 'center', paddingLeft: 40, paddingRight: 40, paddingTop: key === 'toolbar' ? 26 : key.startsWith('row-') ? 0 : key === 'mix' ? 20 : 28, paddingBottom: key === 'note' ? 40 : 0 }}><div style={{ ...column, flexGrow: 1, flexBasis: 0, width: '100%', maxWidth: 960 }}>{content}</div></div>)}</div>
}

const LIMITS = [
  { name: 'five_hour', used_percent: 34, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 2 * 3600 + 14 * 60 },
  { name: 'seven_day', used_percent: 61, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 3 * 86400 },
]

function ContextSection() {
  const t = useTheme()
  const only = process.env.USAGE_CONTEXT
  const entries = Object.entries(CONTEXTS).filter(([name]) => !only || name === only)
  return (
    <div style={{ ...row, alignItems: 'flex-start', flexWrap: 'wrap', gap: 24, padding: 28 }}>
      {entries.map(([name, context]) => (
        <div key={name} testId={`usage-context-${name}`} style={{ ...popoverStyle(t), borderRadius: 18, width: 304, padding: 16, display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <UsagePopover context={context} kind="claude-code" window={null} compactAt={null} cache={null} remaining={0} limits={LIMITS} accountName={null} accountColor={null} />
        </div>
      ))}
    </div>
  )
}

export const sections: Record<string, ComponentType> = { usage: UsageReportSection, 'usage-context': ContextSection }
