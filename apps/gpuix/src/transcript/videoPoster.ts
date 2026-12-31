// A video's thumbnail: one frame a little way in, made on this computer and kept with the other cached pictures, so it is
// drawn once per video. macOS and Windows ask the system (`webHost.videoPoster`); on Linux, and for WebM on a Mac, ffmpeg makes it when the
// computer has one. Without either the player shows no picture until it plays.
import { useEffect, useState } from 'react'
import { existsSync, readFileSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { webHost } from '../native/webview.ts'
import { threadClientOrNull } from '../state.ts'
import { imageCachePath } from './imageFiles.ts'
import { imageSize } from './images.tsx'

export type Poster = { path: string; width: number; height: number; duration: number }
/** Twice the widest the player is drawn in a reply. */
const WIDTH = 1120
const AT_ONCE = 2
const known = new Map<string, Poster | null>()
let running = 0
const waiting: (() => void)[] = []

/** The thumbnail made earlier, read once. */
function saved(key: string): Poster | null | undefined {
  if (known.has(key)) return known.get(key)
  try {
    const file = fileFor(key), about = JSON.parse(readFileSync(`${file}.json`, 'utf8')) as Omit<Poster, 'path'>
    if (existsSync(file) && about.width > 0 && about.height > 0) { const poster = { ...about, path: file }; known.set(key, poster); return poster }
  } catch { /* Not made yet. */ }
  return undefined
}
const fileFor = (key: string) => imageCachePath(`video-${Bun.hash(key).toString(16).padStart(16, '0')}.jpg`)

/** Half a minute for a slow connection; a stuck one gives its place to the next. */
async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true, timeout: 30_000 })
  const text = await new Response(child.stdout).text()
  if (await child.exited !== 0) throw Error('No frame.')
  return text
}
async function withFfmpeg(url: string, path: string): Promise<Omit<Poster, 'path'>> {
  const ffmpeg = Bun.which('ffmpeg'), ffprobe = Bun.which('ffprobe')
  if (!ffmpeg || !ffprobe) throw Error('No ffmpeg.')
  // The file may name others: only its own address is read.
  const read = ['-v', 'error', '-protocol_whitelist', 'http,tcp']
  const duration = Number((await run([ffprobe, ...read, '-show_entries', 'format=duration', '-of', 'csv=p=0', url])).trim()) || 0
  await run([ffmpeg, ...read, '-ss', String(Math.min(3, duration / 4)), '-i', url, '-frames:v', '1', '-vf', `scale='min(${WIDTH},iw)':-2`, '-q:v', '3', '-f', 'mjpeg', '-protocol_whitelist', 'file', '-y', path])
  const size = imageSize(path)
  if (!size) throw Error('No frame.')
  return { ...size, duration }
}

async function make(threadId: string, path: string, key: string): Promise<Poster> {
  const client = threadClientOrNull(threadId)
  if (!client) throw Error('Away.')
  const { ticket, mime } = await client.call('threads.videos.get', { thread_id: threadId, path, play: true })
  if (!ticket) throw Error('No address.')
  const page = await client.openPage(`/video/${encodeURIComponent(ticket)}/media`)
  const file = fileFor(key), part = `${file}.${process.pid}.part.jpg`
  try {
    const about = webHost.videoTypes.includes(mime) ? await webHost.videoPoster(page.url, mime, part, WIDTH) : await withFfmpeg(page.url, part)
    await rename(part, file)
    await writeFile(`${file}.json`, JSON.stringify(about))
    return { ...about, path: file }
  } finally {
    page.close()
    void client.call('previews.close', { ticket }).catch(() => {})
    void rm(part, { force: true })
  }
}

/** `key` names this content of the file (its size is in it); null until that is known. Made once the row is on screen. */
export function useVideoPoster(threadId: string | null, path: string | null, key: string | null, onScreen: boolean): Poster | null {
  const [, redraw] = useState(0)
  const poster = key ? saved(key) : undefined
  useEffect(() => {
    if (!threadId || !path || !key || !onScreen || poster !== undefined) return
    let alive = true, started = false
    const begin = () => {
      started = true; running++
      void make(threadId, path, key).then(made => known.set(key, made), () => known.set(key, null)).finally(() => {
        running--
        waiting.shift()?.()
        if (alive) redraw(n => n + 1)
      })
    }
    if (running < AT_ONCE) begin(); else waiting.push(begin)
    return () => { if (!started) { const at = waiting.indexOf(begin); if (at >= 0) waiting.splice(at, 1) } alive = false }
  }, [threadId, path, key, onScreen, poster === undefined])
  return poster ?? null
}
