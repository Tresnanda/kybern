import { useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useEffect, useRef, useState } from 'react'
import { relativeTime } from '@/lib/format'
import { rowReason } from '../../../../../packages/kybern-client/src/pullRequests.ts'
import { ContextMenu, Menu, MenuItem } from '../../nav/overlay.tsx'
import { IconButton } from '../../kit/IconButton.tsx'
import { isPrimary } from '../../platform/keys.ts'
import { N } from '../../nav/glyphs.ts'
import { RADIUS } from '../../kit/controls.ts'
import { HoverCard } from '../../kit/HoverCard.tsx'
import { ink, Label, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { DiffStat, Reason, RepoBadge, showsReason } from './parts.tsx'
import { memberName, type Row } from './model.ts'

/**
 * One pull request in two steady lines: the title (one line, the full title in the hover card and the detail) with its
 * number, then why it is where it is, leading, and trailing the quiet diff size and, when the list mixes repositories,
 * the repository as its badge at the row's edge. Every row is the same height, so the reasons line up in one column a
 * scan can follow and the repositories in another.
 */
export const PrListRow = memo(function PrListRow({ item: { pr, project }, showRepo = true, selected, focused, onOpen, onFocus, onKey, onOpenInTab }: { onOpenInTab?: () => void; item: Row; showRepo?: boolean; selected: boolean; focused: boolean; onOpen: () => void; onFocus: () => void; onKey: (key: string) => void }) {
  const t = useTheme(); const { renderer } = useGpuix(); const ref = useRef<PublicInstance | null>(null)
  // A click focuses the row itself: asking again would only move focus (and the list) once more.
  useEffect(() => { const node = ref.current; if (focused && node && renderer?.getFocusedElementId?.() !== node.id) renderer?.focusElement?.(node.id) }, [focused, renderer])
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const showActions = !!onOpenInTab && (hovered || focused || selected || menuOpen || at !== null)
  const openTabItem = onOpenInTab && <MenuItem id="open-tab" testId="pr-row-open-tab" label="Open in tab" onSelect={onOpenInTab} />
  const reason = rowReason(pr)
  const repo = memberName(project, pr.repo)
  const badge = repo ?? project.name
  return <div onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)} style={{ display: 'flex', position: 'relative', alignItems: 'center', paddingLeft: 8, paddingRight: 8 }}>
    <HoverCard testId="pr-card-row" side="right" align="start" sideOffset={10} rootStyle={{ flexGrow: 1 }} style={{ padding: 10, gap: 2, maxWidth: 320 }} trigger={
      <div ref={ref} testId={pr.repo ? `pr-row-${pr.repo}-${pr.number}` : `pr-row-${pr.number}`} role="button" aria-current={selected ? 'page' : undefined} aria-label={`${repo ? `${repo}: ` : ''}${pr.title} #${pr.number}, ${reason.label}`} tabIndex={0} onFocus={onFocus} onClick={e => { if (onOpenInTab && isPrimary(e.modifiers)) onOpenInTab(); else onOpen() }}
        onAuxClick={e => { if (onOpenInTab && (e.isRightClick || e.button === 2)) setAt({ x: e.x ?? 0, y: e.y ?? 0 }) }} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onOpen(); else onKey(e.key ?? '') }}
        style={{ ...column, flexGrow: 1, gap: 3, paddingLeft: 10, paddingRight: 10, paddingTop: 7, paddingBottom: 8, borderRadius: RADIUS.md, backgroundColor: selected ? ink(t, .07) : hovered ? t.hover : 'transparent', hover: { backgroundColor: selected ? ink(t, .07) : t.hover } }}>
        <div style={{ ...row, gap: 8 }}>
          <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{pr.title}</Label>
          <div style={{ flexShrink: 0, minWidth: onOpenInTab ? 24 : undefined, height: 18 }}>
            <Label color={t.textTertiary} size={12} lineHeight={18} style={{ opacity: showActions ? 0 : 1 }}>{`#${pr.number}`}</Label>
          </div>
        </div>
        <div style={{ ...row, gap: 8, height: 18 }}>
          {showsReason(reason) && <Reason testId="pr-badge-reason" reason={reason} />}
          <div style={{ flexGrow: 1 }} />
          <DiffStat additions={pr.additions} deletions={pr.deletions} />
          {showRepo && <RepoBadge testId="pr-badge-repo" name={badge} projectId={project.id} {...(pr.repo ? { repo: pr.repo } : {})} maxWidth={112} />}
        </div>
      </div>
    }>
      <Label color={t.text} size={13} lineHeight={18} weight={500}>{pr.title}</Label>
      <Label color={t.textTertiary} size={12} lineHeight={16}>{`#${pr.number} · ${pr.author || 'Unknown author'}`}</Label>
      <Label color={t.textSecondary} size={12} lineHeight={16}>{`${pr.head} → ${pr.base}`}</Label>
      <Label color={t.textTertiary} size={12} lineHeight={16}>{`Updated ${relativeTime(pr.updated_at)}`}</Label>
    </HoverCard>
    {/* A sibling overlay avoids bubbling the menu click into row selection. */}
    {showActions && <Menu align="end" onOpenChange={setMenuOpen} rootStyle={{ position: 'absolute', right: 18, top: 5 }} testId={`pr-row-menu-${pr.repo ?? 'single'}-${pr.number}`} trigger={() => <IconButton testId={`pr-row-more-${pr.repo ?? 'single'}-${pr.number}`} icon={N.ellipsis} size="sm" label="Pull request actions" />}>
      {openTabItem}
    </Menu>}
    {at && <ContextMenu at={at} onClose={() => setAt(null)} testId={`pr-row-context-${pr.repo ?? 'single'}-${pr.number}`}>
      {openTabItem}
    </ContextMenu>}
  </div>
})
