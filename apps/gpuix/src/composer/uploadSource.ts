import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { ATTACHMENT_LIMIT_BYTES } from '../../../../packages/kybern-client/src/machineTarget.ts'

/** What an upload sends. `stream` starts from the first byte each time, so a retry can send it again. */
export interface UploadSource {
  name: string
  mediaType: string
  size: number
  stream: () => AsyncIterable<Uint8Array>
}

/** A file that can't be attached as it is; `reason` is the whole sentence people read. Trying again changes nothing. */
export class CannotAttach extends Error {
  constructor(readonly reason: string) { super(reason) }
}

const LIMIT_MB = ATTACHMENT_LIMIT_BYTES / (1024 * 1024)
const PIECE = 64 * 1024
/** A folder with more files than this is a project or a dependency tree, not an attachment. */
const FOLDER_FILES = 2000

const tooLarge = (name: string) => new CannotAttach(`${name} is larger than ${LIMIT_MB} MB. Attach a smaller file or paste a link to it.`)
const unreadable = (name: string) => new CannotAttach(`Can’t read ${name}. Check that it’s still there and that Kybern is allowed to open it.`)

export const fileName = (path: string) => basename(path) || path

/** Opens a file, a folder (packed as `<name>.tar.gz`, which every system an agent runs on can unpack) or a pasted image's data URI. */
export async function openSource(path: string, name = fileName(path), mediaType?: string): Promise<UploadSource> {
  const pasted = /^data:[^,]*;base64,/.exec(path)
  if (pasted) return bytesSource(name, mediaType ?? 'application/octet-stream', Buffer.from(path.slice(pasted[0].length), 'base64'))
  const info = await stat(path).catch(() => { throw unreadable(name) })
  if (info.isDirectory()) return packFolder(path)
  if (!info.isFile()) throw unreadable(name)
  if (info.size > ATTACHMENT_LIMIT_BYTES) throw tooLarge(name)
  const file = Bun.file(path)
  return {
    name,
    mediaType: file.type || 'application/octet-stream',
    size: info.size,
    async *stream() {
      // Read as it goes out, so a big file is never in memory whole. A log that grows meanwhile sends what it held at the start.
      for (let at = 0; at < info.size;) {
        const piece = await file.slice(at, Math.min(at + PIECE, info.size)).bytes().catch(() => { throw unreadable(name) })
        if (!piece.length) throw unreadable(name)
        at += piece.length
        yield piece
      }
    },
  }
}

export function bytesSource(name: string, mediaType: string, bytes: Uint8Array): UploadSource {
  if (bytes.length > ATTACHMENT_LIMIT_BYTES) throw tooLarge(name)
  return {
    name,
    mediaType,
    size: bytes.length,
    async *stream() { for (let at = 0; at < bytes.length; at += PIECE) yield bytes.subarray(at, at + PIECE) },
  }
}

async function packFolder(path: string): Promise<UploadSource> {
  const name = fileName(path)
  const files: Record<string, Uint8Array> = {}
  let count = 0, size = 0
  try {
    // Links are left out: they can lead anywhere, back into the folder included.
    for await (const inside of new Bun.Glob('**/*').scan({ cwd: path, dot: true, onlyFiles: true, followSymlinks: false })) {
      if (fileName(inside) === '.DS_Store') continue
      if (++count > FOLDER_FILES) throw new CannotAttach(`${name} has more than ${FOLDER_FILES.toLocaleString('en')} files. Attach only the files the agent needs.`)
      const file = Bun.file(`${path}/${inside}`)
      size += file.size
      if (size > ATTACHMENT_LIMIT_BYTES) throw tooLarge(name)
      files[`${name}/${inside.replaceAll('\\', '/')}`] = await file.bytes()
    }
  } catch (error) { throw error instanceof CannotAttach ? error : unreadable(name) }
  if (!count) throw new CannotAttach(`${name} is empty. There’s nothing in it to attach.`)
  return bytesSource(`${name}.tar.gz`, 'application/gzip', await new Bun.Archive(files, { compress: 'gzip' }).bytes())
}
