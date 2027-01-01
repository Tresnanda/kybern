// What stands for a project: its logo, or the folder. Use it wherever a folder names a project, so a logo shows everywhere at once.
// The logo takes exactly the folder's box, and its picture the folder's drawn width inside it, so no row moves when one is added.
import type { StyleDesc } from '@gpuix/react'
import type { ReactNode } from 'react'
import { isGroupProject } from '../../../../packages/kybern-client/src/groups.ts'
import type { Project } from '../../../../packages/kybern-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { lighter, MENU, MenuLead } from '../kit/menuRow.tsx'
import { N } from '../nav/glyphs.ts'
import { useLogoImage } from '../spaces/images.ts'
import { useTheme } from '../ui.tsx'
import { useProjectLogoAsset } from './logos.ts'

/** How much of its box the folder glyph draws: 22 of 24, stroke included. */
const DRAWN = 22 / 24

/** A project's logo as an image source, once there is one to show. */
export function useProjectLogo(projectId: string | null | undefined): string | null {
  const t = useTheme()
  return useLogoImage(useProjectLogoAsset(projectId, t.variant === 'dark'))
}

/** The lead of a `PickerChip` that names `project`: its logo, else the folder glyph, which follows the chip's own colours. */
export function useProjectMark(project: Pick<Project, 'id' | 'kind'> | null | undefined): { icon: string } | { lead: ReactNode } {
  const logo = useProjectLogo(project?.id)
  return logo ? { lead: <LogoImage source={logo} size={14} /> } : { icon: project && isGroupProject(project) ? N.folders : N.folder }
}

export function LogoImage({ source, size, style }: { source: string; /** The box; the picture fills as much of it as a folder glyph does. */ size: number; style?: StyleDesc }) {
  const drawn = Math.round(size * DRAWN * 2) / 2
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, flexShrink: 0, pointerEvents: 'none', ...style }}>
      <img src={source} alt="" objectFit="contain" style={{ width: drawn, height: drawn }} />
    </div>
  )
}

export function ProjectIcon({ projectId, group = false, open = false, size = 16, color, menu = false, style }: {
  projectId: string | null | undefined
  /** Several repositories: stacked folders. */
  group?: boolean
  /** Its threads are showing: the open folder. */
  open?: boolean
  size?: number
  color?: string
  /** A menu row's leading mark, in the menu's column, size and stroke. */
  menu?: boolean
  style?: StyleDesc
}) {
  const t = useTheme()
  const logo = useProjectLogo(projectId)
  const glyph = group ? N.folders : open ? N.folderOpen : N.folder
  const box = menu ? MENU.icon : size
  const mark = logo
    ? <LogoImage source={logo} size={box} style={style} />
    : <Icon source={menu ? lighter(glyph) : glyph} size={box} color={color ?? t.textTertiary} style={style} />
  return menu ? <MenuLead>{mark}</MenuLead> : mark
}
