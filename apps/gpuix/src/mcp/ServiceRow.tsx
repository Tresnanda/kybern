// A service Kybern knows, in the add sheet: pressing it adds it. What it does is a tooltip; its name and mark are enough to pick it.
import { useControls } from '../kit/controls.ts'
import { Tip } from '../nav/overlay.tsx'
import { RowTitle } from '../settings/type.tsx'
import { useTheme } from '../ui.tsx'
import type { CatalogEntry } from './catalog.ts'
import { ServerTile } from './ServerTile.tsx'

export function ServiceRow({ entry, onAdd }: { entry: CatalogEntry; onAdd: () => void }) {
  const t = useTheme()
  const c = useControls()
  return <Tip label={entry.description} side="bottom" size={18}>
    <div testId={`mcp-service-${entry.id}`} role="button" tabIndex={0} aria-label={`Add ${entry.name}`} onClick={onAdd} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onAdd() }}
      style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', height: 44, paddingLeft: 8, paddingRight: 8, borderRadius: 10, cursor: 'pointer', hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } }}>
      <ServerTile name={entry.id} brand={entry.id} size={28} />
      <RowTitle truncate>{entry.name}</RowTitle>
    </div>
  </Tip>
}
