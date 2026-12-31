// "Open in" on the environment panel's title: the thread's folder in an editor or the file manager. A folder on another machine
// opens in the editors that work over SSH; a sandbox's opens in none.
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { S } from '../settings/glyphs.ts'
import { useNetwork } from '../machines/network.ts'
import { toastProblem } from '../problems/toast.ts'
import { openQuietly, osLabels } from '../platform/os.ts'
import { defaultEditor, folderEditors, installedEditors, openFolderIn, remoteFolder } from '../dock/editors.ts'

export function OpenIn({ folder, here, machineId }: { folder: string; /** The folder is on this computer. */ here: boolean; /** The other machine it is on. */ machineId?: string }) {
  const members = useNetwork().status?.members
  const remote = here || !machineId ? null : remoteFolder(members?.find((member) => member.machine_id === machineId)?.ts_name, folder)
  const target = here ? folder : remote
  const editors = target ? folderEditors(installedEditors(), !here) : []
  if (!target || (!here && !editors.length)) return null
  const last = defaultEditor()?.id
  // The editor used last leads.
  const ordered = [...editors.filter((editor) => editor.id === last), ...editors.filter((editor) => editor.id !== last)]
  return <Menu testId="environment-open-in" align="end" width={208} trigger={() => <IconButton label="Open in…" icon={S.externalLink} size="sm" glyph={14} quiet />}>
    {ordered.map((editor) => <MenuItem key={editor.id} id={editor.id} testId={`environment-open-${editor.id}`} label={editor.name} onSelect={() => void openFolderIn(editor, target).catch((error) => toastProblem(error, { action: `open the folder in ${editor.name}` }))} />)}
    {here && ordered.length > 0 && <MenuSeparator />}
    {here && <MenuItem id="folder" testId="environment-open-folder" label={osLabels().fileManager} onSelect={() => openQuietly(folder)} />}
  </Menu>
}
