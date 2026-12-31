// Composer glyphs, the same Hugeicons the desktop maps in `lib/kit/icons.tsx`
// (2.25 stroke unless noted). Pass to `<Icon source={…}>`.
import {
  AtIcon,
  Attachment01Icon,
  Cancel01Icon,
  ClipboardCopyIcon,
  ClipboardPasteIcon,
  Clock01Icon,
  Comment01Icon,
  CommandLineIcon,
  CubeIcon,
  Edit03Icon,
  FlashIcon,
  GitBranchIcon,
  GitForkIcon,
  File01Icon,
  CursorPointer01Icon,
  FolderLibraryIcon,
  Image01Icon,
  Key01Icon,
  LockKeyholeIcon,
  Target02Icon,
  Upload01Icon,
  WorkflowSquare01Icon,
  Note01Icon,
  PuzzleIcon,
  Refresh01Icon,
  RefreshIcon,
  Search01Icon,
  ShieldCheckIcon,
  ShieldIcon,
  StarIcon,
  SquareArrowDown01Icon,
  SlashIcon,
  Tick02Icon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import { filled, glyph, ICONS } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'

export const G = {
  folder: ICONS.folder,
  /** `DeviceLaptopIcon` (Checkout). */
  laptop: ICONS.laptop,
  /** `LockKeyholeIcon` (Ask for approval): nothing runs until you say so; the padlock mobile draws for this mode. */
  lock: glyph(LockKeyholeIcon),
  /** `PencilIcon` = Edit03 (Approve edits). */
  pencil: glyph(Edit03Icon),
  /** `ShieldCheckIcon` (Approve for me). */
  shieldCheck: glyph(ShieldCheckIcon),
  /** `ShieldIcon` (Full access). */
  shield: glyph(ShieldIcon),
  /** `CheckIcon` = Tick02. Menu radio indicators draw it at 12px with a 2 stroke. */
  check: glyph(Tick02Icon, 2),
  checkBold: glyph(Tick02Icon),
  paperclip: glyph(Attachment01Icon),
  branch: glyph(GitBranchIcon),
  /** `WorktreeIcon` = GitFork. */
  worktree: glyph(GitForkIcon),
  message: glyph(Comment01Icon),
  /** `NoteIcon`; rows in the @ picker draw every non-task glyph at stroke 2. */
  note: glyph(Note01Icon, 2),
  file: glyph(File01Icon),
  /** `WorkflowIcon` = WorkflowSquare01 (compact, reconnect, activity). */
  workflow: glyph(WorkflowSquare01Icon),
  /** Changes is the plain pencil (`N.pencil`, Edit03), as in the Environment panel: Edit02's underline sat ~2 px below the label's baseline (#438). */
  changes: N.pencil,
  /** `FoldersIcon` = FolderLibrary at the folder stroke. */
  folders: glyph(FolderLibraryIcon, 2),
  star: glyph(StarIcon),
  starFilled: filled(StarIcon),
  refresh: glyph(RefreshIcon),
  /** `ResetIcon`: Refresh01 mirrored (the desktop flips it with `-scale-x-100`). */
  reset: glyph(Refresh01Icon)
    .replace(/(<svg[^>]*>)/, '$1<g transform="translate(24 0) scale(-1 1)">')
    .replace('</svg>', '</g></svg>'),
  x: glyph(Cancel01Icon),
  bolt: filled(FlashIcon),
  boltOutline: glyph(FlashIcon),
  skill: glyph(CubeIcon),
  plugin: glyph(PuzzleIcon),
  terminal: glyph(CommandLineIcon),
  search: glyph(Search01Icon),
  clock: glyph(Clock01Icon),
  /** `Key01Icon`: a stored secret's chip and the catcher's strip. */
  key: glyph(Key01Icon),
  /** `Target02Icon`: an element the user pointed at. */
  target: glyph(Target02Icon),
  pointer: glyph(CursorPointer01Icon),
  image: glyph(Image01Icon),
  upload: glyph(Upload01Icon),
  at: glyph(AtIcon),
  slash: glyph(SlashIcon),
  /** Kybern's own tools, in the composer's + menu. */
  tools: glyph(Wrench01Icon),
  clipboardSend: glyph(ClipboardCopyIcon),
  clipboardPaste: glyph(ClipboardPasteIcon),
  /** The stop control's 10px rounded square. */
  background: glyph(SquareArrowDown01Icon),
  stop: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" rx="2" fill="#000"/></svg>',
} as const
