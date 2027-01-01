// "Add a logo" in a project's menu. Not there when the daemon is older than logos.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { PROJECT_LOGO_COPY } from '../../../../packages/kybern-client/src/projectLogos.ts'
import { showDialog } from '../dialogs/store.ts'
import { N } from '../nav/glyphs.ts'
import { MenuItem } from '../nav/overlay.tsx'
import { useLogosSupported, useProjectLogoAsset } from './logos.ts'

/** Clear space between a row and the popover beside it. */
const BESIDE = 8

export function LogoMenuItem({ projectId, row, at }: { projectId: string; /** The row whose icon it changes: the popover opens beside it. */ row: { current: PublicInstance | null }; /** Where the menu opened, should the row be gone. */ at: { x: number; y: number } }) {
  const { renderer } = useGpuix()
  const supported = useLogosSupported()
  const logo = useProjectLogoAsset(projectId, false)
  if (!supported) return null
  const open = () => {
    const box = row.current && renderer?.getElementBounds?.(row.current.id)
    showDialog({ kind: 'logo', projectId, at: box ? { x: box.x + box.width + BESIDE, y: box.y } : at })
  }
  return <MenuItem id="logo" testId="project-menu-logo" icon={N.image} label={logo ? PROJECT_LOGO_COPY.change : PROJECT_LOGO_COPY.add} onSelect={open} />
}
