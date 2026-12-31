// "Add a logo" in a project's menu. Not there when the daemon is older than logos.
import { PROJECT_LOGO_COPY } from '../../../../packages/kybern-client/src/projectLogos.ts'
import { showDialog } from '../dialogs/store.ts'
import { N } from '../nav/glyphs.ts'
import { MenuItem } from '../nav/overlay.tsx'
import { useLogosSupported, useProjectLogoAsset } from './logos.ts'

export function LogoMenuItem({ projectId }: { projectId: string }) {
  const supported = useLogosSupported()
  const logo = useProjectLogoAsset(projectId, false)
  if (!supported) return null
  return <MenuItem id="logo" testId="project-menu-logo" icon={N.image} label={logo ? PROJECT_LOGO_COPY.change : PROJECT_LOGO_COPY.add} onSelect={() => showDialog({ kind: 'logo', projectId })} />
}
