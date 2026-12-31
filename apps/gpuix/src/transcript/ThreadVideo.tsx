// A video in an agent reply (`![Demo](out/demo.mp4)` on a line of its own, the image syntax): MP4, WebM or MOV. Its picture
// with ▶ on it; a press plays it right there, and Expand moves the same player to the middle of the window.
//
// - macOS (MP4, MOV) and Windows: the system's own player (`videoPlayer.ts`), its frames drawn in the picture's box, the controls Kybern's own,
//   under it. The file comes from the thread's machine by byte range (`/video/{ticket}/media`, `thread_video.rs`), this computer,
//   another one or a sandbox alike.
// - Linux, WebM on a Mac and a web address: ▶ opens the system's player or browser (`actOnThreadFile` downloads a copy of
//   another machine's file first).
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { PauseIcon, PlayIcon, SquareArrowExpand01Icon, SquareArrowShrink01Icon, VolumeHighIcon, VolumeOffIcon } from '@hugeicons/core-free-icons'
import { videoReference } from '../../../../packages/kybern-client/src/responseImages.ts'
import { sandboxClosed } from '../../../../packages/kybern-client/src/sandboxes.ts'
import { describeProblem } from '../../../../packages/kybern-client/src/problems.ts'
import { SANDBOX_SUBJECTS } from '../../../../packages/kybern-client/src/types.ts'
import { machineOfThreadId, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { useEnvironment } from '../shell/environment.ts'
import { filled, glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { Rise } from '../motion/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { useControls } from '../kit/controls.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { BAR, GAP, lightboxRect, PREVIEW_RADIUS, SCRIM } from '../motion/ImageMorph.tsx'
import { useWebOcclusion, WebLayer } from '../native/web-occlusion.ts'
import { useCoversPage } from '../shell/pageCover.ts'
import { VideoSurface } from '../native/VideoSurface.tsx'
import { useChatHidden } from '../tabs/hidden.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { observeElementBounds } from '../native/layout.ts'
import { openTarget, osLabels } from '../platform/os.ts'
import { useRowOnScreen, useTranscriptRowLease } from './Window.tsx'
import { actOnThreadFile } from './threadFiles.ts'
import { boxFor } from './images.tsx'
import { Scrubber } from './Scrubber.tsx'
import { useVideoPoster, type Poster } from './videoPoster.ts'
import { clock, closeVideo, muteVideo, openVideo, pauseVideo, playsVideo, seekVideo, toggleVideo, useVideoPlayer, type PlayerView } from './videoPlayer.ts'
import { alpha, muted } from './kit.tsx'

/** Solid, as every player's are: the outlined ones read as decoration on a picture. */
const PLAY = filled(PlayIcon), PAUSE = filled(PauseIcon)
const SOUND = glyph(VolumeHighIcon), SILENT = glyph(VolumeOffIcon)
const EXPAND = glyph(SquareArrowExpand01Icon), SHRINK = glyph(SquareArrowShrink01Icon)
/** The largest a video is drawn in a reply, and the least room its controls need under a tall one. */
const MAX = { width: 560, height: 400 }, CONTROLS_MIN = 300
/** How far an arrow key moves. */
const STEP = 5
const CACHE_ENTRIES = 256
/** How long a video plays on out of view, in milliseconds: a quick scroll past and back doesn't stop it. */
const AWAY = 400

/** The reference as the message wrote it: `<…>` destinations unwrapped, `file://` kept for the daemon to read. */
const reference = (source: string) => source.replace(/^<(.*)>$/, '$1')
const baseName = (value: string) => value.split(/[\\/]/).pop() || value
/** The size to lay out in `width`: a video grows to the reply's room, whatever it was recorded at. */
export function videoBox(size: { width: number; height: number } | null, width: number): { width: number; height: number } {
  const shape = size ?? { width: 16, height: 9 }, k = 4096 / Math.max(shape.width, shape.height)
  return boxFor({ width: shape.width * k, height: shape.height * k }, Math.min(MAX.width, width), MAX.height)
}

type Info = { name: string; size: number; mime: string }
type Failure = { reason: string; retryable: boolean }
const cache = new Map<string, Info>()

/** What the card says when the daemon cannot give the video. An older daemon (no `threads.videos.get`) is no failure:
 *  ▶ still opens the file in the system's player. */
export function videoFailure(error: unknown): Failure | null {
  const view = describeProblem(error, { action: 'play the video' })
  if (view.kind === 'update_needed' || view.subject === SANDBOX_SUBJECTS.unsupported) return null
  if (view.subject?.startsWith('sandbox_')) return { reason: `${view.title}. ${view.body}`, retryable: true }
  if (view.kind === 'not_found') return { reason: 'Video not found. Retry once the agent has saved it.', retryable: true }
  if (view.kind === 'invalid_input') return { reason: 'Not an MP4, WebM or MOV video.', retryable: false }
  if (view.kind === 'permission') return { reason: 'This device cannot read files on that machine. Pair it again in Settings → Machines.', retryable: false }
  return { reason: 'Unable to read the video. Try again.', retryable: true }
}

function useVideoInfo(threadId: string | null, path: string | null) {
  const environment = useEnvironment()
  const key = `${environment.revision}:${threadId}:${path}`
  // `legacy`: the machine's daemon predates `threads.videos.get`; its videos open in the system's player.
  const [state, setState] = useState<{ key: string; info?: Info; failure?: Failure; legacy?: boolean; attempt: number }>(() => ({ key, info: cache.get(key), attempt: 0 }))
  const current = state.key === key ? state : { key, info: cache.get(key), attempt: 0 }
  const live = useThreadLive(threadId)
  // A sandbox that woke gives what it couldn't while it slept.
  const awake = useApp((s) => !sandboxClosed(s.threads.find((thread) => thread.id === threadId)?.sandbox))
  useEffect(() => {
    if (!threadId || !path || cache.has(key)) return
    const client = threadClientOrNull(threadId)
    if (!client) return
    let alive = true
    void client.call('threads.videos.get', { thread_id: threadId, path }).then(result => {
      if (!alive) return
      const info = { name: result.name, size: result.size, mime: result.mime }
      cache.delete(key); cache.set(key, info)
      while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
      setState({ key, info, attempt: current.attempt })
    }, error => {
      if (!alive) return
      const failure = videoFailure(error)
      setState(failure ? { key, failure, attempt: current.attempt } : { key, legacy: true, attempt: current.attempt })
    })
    return () => { alive = false }
  }, [key, current.attempt, live, awake])
  return { ...current, retry: () => setState({ key, attempt: current.attempt + 1 }) }
}

/** A reply's video. `source` is the reference as written; `alt` the caption. */
export function ThreadVideo({ threadId, source, alt }: { threadId: string | null; source: string; alt: string }) {
  const t = useTheme(), c = useControls(), renderer = useGpuixRequired()
  const video = videoReference(source)
  const local = video?.kind === 'local' ? reference(source) : null
  const info = useVideoInfo(threadId, local)
  const key = info.info ? `${(threadId && machineOfThreadId(threadId)) ?? ''}:${threadId}:${local}:${info.info.size}` : null
  const seen = useRowOnScreen(), hidden = useChatHidden()
  const poster = useVideoPoster(threadId, local, key, seen)
  const player = useVideoPlayer(key ?? '')
  const [large, setLarge] = useState(false)
  const [room, setRoom] = useState<number>(MAX.width)
  const block = useRef<PublicInstance | null>(null), picture = useRef<PublicInstance | null>(null)
  // The row stays while its video is open: scrolled away it is only paused.
  useTranscriptRowLease(!!player)
  const playerId = player?.id
  // Out of view: the row, or only its picture. A row that a jump takes away paints nothing, so its picture's last bounds still
  // say visible.
  const [clipped, setClipped] = useState(false)
  useEffect(() => playerId && picture.current ? observeElementBounds(renderer, picture.current.id, e => setClipped(!e.clippedRect)) : undefined, [renderer, playerId])
  const away = !large && (!seen || hidden || clipped) && (player?.state === 'playing' || player?.state === 'waiting')
  useEffect(() => {
    if (!away) return
    const timer = setTimeout(pauseVideo, AWAY)
    return () => clearTimeout(timer)
  }, [away])
  useEffect(() => { if (key) return () => closeVideo(key) }, [key])
  useEffect(() => block.current ? observeElementBounds(renderer, block.current.id, e => { const width = e.rect?.width; if (width) setRoom(old => Math.abs(old - width) < 1 ? old : width) }) : undefined, [renderer])
  if (!video) return null
  const name = info.info?.name ?? baseName(video.kind === 'remote' ? new URL(video.value).pathname : video.value)
  const title = alt || name
  const failure = info.failure
  const inApp = !!key && !!info.info && playsVideo(info.info.mime)
  // Nothing to show: only as tall as saying so.
  const box = { ...videoBox(poster, room), ...(failure ? { height: 112 } : {}) }, row = player ? Math.min(room, Math.max(box.width, CONTROLS_MIN)) : box.width
  const outside = () => { if (video.kind === 'remote') void openTarget(video.value); else if (threadId && local) void actOnThreadFile(threadId, local, 'open') }
  const press = () => {
    if (failure) return
    if (player) toggleVideo()
    else if (inApp) openVideo({ key: key!, threadId: threadId!, path: local!, mime: info.info!.mime })
    else outside()
  }
  const expand = () => { if (!player) press(); setLarge(true) }
  return <Rise kind="row">
    <div ref={block} style={{ display: 'flex', flexDirection: 'column', width: '100%', marginTop: 12, marginBottom: 12 }}>
      <div ref={picture} testId="thread-video" role="button" aria-label={`${player?.state === 'playing' ? 'Pause' : 'Play'} ${title}`} tabIndex={failure ? -1 : 0}
        onClick={press} onKeyDown={e => { if (!failure) keys(e, player, press) }}
        style={{ position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, width: box.width, height: box.height, borderRadius: 12, overflow: 'hidden',
          backgroundColor: poster ? '#000000' : ink(t, 0.06), ...(failure ? {} : { cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 2 } }) }}>
        {poster && <img src={poster.path} objectFit="cover" style={{ position: 'absolute', left: 0, top: 0, width: box.width, height: box.height, borderRadius: 12, borderWidth: 1, borderColor: alpha(t.variant === 'dark' ? '#ffffff' : '#000000', 0.1), pointerEvents: 'none' }} />}
        {player?.id && player.started && player.state !== 'failed' && <VideoSurface id={player.id} width={box.width} height={box.height} radius={12} />}
        {failure ? <div testId="thread-video-failed" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, paddingLeft: 24, paddingRight: 24 }}>
          <Label color={muted(t)} size={13} lineHeight={18}>{failure.reason}</Label>
          <div style={{ display: 'flex', gap: 8 }}>
            {failure.retryable && <Button size="sm" testId="thread-video-retry" onClick={info.retry}>Retry</Button>}
            {!failure.retryable && threadId && local && <Button size="sm" testId="thread-video-reveal" onClick={() => void actOnThreadFile(threadId, local, 'reveal')}>{showLabel()}</Button>}
          </div>
        </div> : player?.state === 'failed' ? <Stopped reason={stopReason(player.error)} onRetry={typeof player.error === 'string' && !player.started ? undefined : toggleVideo} onOpen={outside} /> : !player?.started && <Start busy={!!player} />}
        {!player && !failure && !!poster?.duration && <div style={{ position: 'absolute', right: 8, bottom: 8, display: 'flex', alignItems: 'center', height: 20, paddingLeft: 6, paddingRight: 6, borderRadius: 6, backgroundColor: SHADE, pointerEvents: 'none' }}>
          <Label color="#ffffff" size={12} weight={500} lineHeight={16} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{clock(poster.duration)}</Label>
        </div>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', width: row, height: 36, paddingTop: 4 }}>
        {player && !large && player.state !== 'failed' ? <Controls player={player} end={<Action icon={EXPAND} label="Expand" testId="thread-video-expand" onPress={() => setLarge(true)} />} />
          : <>
            <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}><Label color={muted(t)} size={13} truncate>{title}</Label></div>
            {inApp && !player && <Action icon={EXPAND} label="Expand" testId="thread-video-expand" onPress={expand} quiet />}
          </>}
      </div>
    </div>
    {large && player && <LargeVideo player={player} poster={poster} label={title} press={press} reveal={threadId && local ? () => void actOnThreadFile(threadId, local, 'reveal') : undefined} open={outside}
      onClose={() => { setLarge(false); if (picture.current) renderer.focusElement?.(picture.current.id) }} />}
  </Rise>
}

const SHADE = 'rgba(0, 0, 0, 0.6)'
const showLabel = () => osLabels().reveal.replace('Reveal', 'Show')

type Key = { key?: string; preventDefault(): void; stopPropagation?(): void }
/** Space or Enter plays and pauses, ← and → move a few seconds, M mutes. */
function keys(e: Key, player: PlayerView | null, press: () => void) {
  if (e.key === 'enter' || e.key === 'space') press()
  else if (player && (e.key === 'left' || e.key === 'right')) seekVideo(player.time + (e.key === 'left' ? -STEP : STEP), true)
  else if (player && e.key === 'm') muteVideo()
  else return
  e.preventDefault(); e.stopPropagation?.()
}

/** ▶ on the picture, a spinner in its place while the video opens. */
function Start({ busy }: { busy: boolean }) {
  return <div testId="thread-video-play" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 52, height: 52, borderRadius: 26, backgroundColor: SHADE, pointerEvents: 'none' }}>
    {/* The triangle's weight is left of its box's middle. */}
    {busy ? <Spinner size={20} color="#ffffff" /> : <div style={{ display: 'flex', marginLeft: 3 }}><Icon source={PLAY} size={22} color="#ffffff" /></div>}
  </div>
}

/** What the daemon said (offline, moved), else that this player can't read it. */
const stopReason = (error: unknown) => (typeof error === 'object' && error ? videoFailure(error)?.reason : null) ?? 'Unable to play the video here.'

function Stopped({ reason, onRetry, onOpen }: { reason: string; onRetry?: () => void; onOpen: () => void }) {
  return <div testId="thread-video-stopped" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: 16, borderRadius: 12, backgroundColor: 'rgba(0, 0, 0, 0.75)' }}>
    <Label color="#ffffff" size={13} lineHeight={18}>{reason}</Label>
    <div style={{ display: 'flex', gap: 8 }}>
      {/* A format this computer can't read stays that way. */}
      {onRetry && <Button size="sm" onClick={onRetry}>Retry</Button>}
      <Button size="sm" onClick={onOpen}>Open in another app</Button>
    </div>
  </div>
}

function Action({ icon, label, onPress, testId, quiet }: { icon: string; label: string; onPress: () => void; testId: string; quiet?: boolean }) {
  return <Tip label={label} side="top" size={28}><IconButton icon={icon} label={label} onClick={onPress} testId={testId} quiet={quiet} /></Tip>
}

/** Play, the time, the scrubber and the sound: one row, under the picture in the reply and in the large player alike. */
function Controls({ player, end }: { player: PlayerView; end: React.ReactNode }) {
  const t = useTheme()
  const [drag, setDrag] = useState<number | null>(null)
  const time = drag ?? player.time, playing = player.state === 'playing' || player.state === 'waiting'
  return <div testId="video-controls" style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
    <Action icon={playing ? PAUSE : PLAY} label={playing ? 'Pause' : 'Play'} testId="video-toggle" onPress={toggleVideo} />
    <div testId="video-time" style={{ display: 'flex', flexShrink: 0 }}><Label color={t.textSecondary} size={12} lineHeight={16} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{`${clock(time)} / ${clock(player.duration)}`}</Label></div>
    <Scrubber value={time} max={player.duration} step={STEP} aria-label="Position" ariaValueText={`${clock(time)} of ${clock(player.duration)}`}
      onDrag={at => { setDrag(at); seekVideo(at, false) }} onCommit={at => { setDrag(null); seekVideo(at, true) }} />
    <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>
      <Action icon={player.muted ? SILENT : SOUND} label={player.muted ? 'Unmute' : 'Mute'} testId="video-mute" onPress={muteVideo} />
      {end}
    </div>
  </div>
}

/** The same player in the middle of the window, over the image viewer's scrim; closing it carries on in the reply. */
function LargeVideo({ player, poster, label, press, reveal, open, onClose }: { player: PlayerView; poster: Poster | null; label: string; press: () => void; reveal?: () => void; open: () => void; onClose: () => void }) {
  const t = useTheme(), renderer = useGpuixRequired()
  const window = useNativeWindowSize()
  const shape = poster ?? { width: 16, height: 9 }, k = 4096 / Math.max(shape.width, shape.height)
  const at = lightboxRect(window, { width: shape.width * k, height: shape.height * k })
  // The bar sits under the picture, where a video's controls are.
  const top = at.y - BAR - GAP, bar = Math.max(at.width, Math.min(420, window.width - 48))
  const web = useWebOcclusion(undefined, 0, 0.6)
  useCoversPage()
  const root = useRef<PublicInstance | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useLayoutEffect(() => { if (player.state === 'failed') closeRef.current() }, [player.state])
  return <anchored backdrop={{ blur: 0 }} position={{ x: 0, y: 0 }} fit="snap" snapMargin={0} deferred priority={4} occlude>
    <div testId={web.id} style={{ display: 'flex' }}>
      <WebLayer.Provider value={web.layer}>
        <div ref={root} testId="video-viewer" role="dialog" aria-label={label} tabIndex={0} autoFocus
          onKeyDown={(e: Key & { modifiers?: { shift?: boolean } }) => {
            // The keys it takes stop here (an empty composer's Escape cancels a turn).
            if (e.key === 'escape' && !kitOverlayOpen()) { e.preventDefault(); e.stopPropagation?.(); onClose() }
            else if (e.key === 'tab' && root.current) { e.preventDefault(); (e.modifiers?.shift ? renderer.focusPreviousWithin : renderer.focusNextWithin)?.call(renderer, root.current.id) }
            else keys(e, player, press)
          }}
          style={{ position: 'relative', width: window.width, height: window.height }}>
          <div testId="video-viewer-scrim" onClick={onClose} style={{ position: 'absolute', left: 0, top: 0, width: window.width, height: window.height, backgroundColor: SCRIM }} />
          <div testId="video-viewer-frame" onClick={press} style={{ position: 'absolute', left: at.x, top, width: at.width, height: at.height, borderRadius: PREVIEW_RADIUS, backgroundColor: '#000000', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
            boxShadow: { offsetX: 0, offsetY: 16, blurRadius: 50, spreadRadius: -12, color: 'rgba(0, 0, 0, 0.6)' } }}>
            {poster && <img src={poster.path} objectFit="cover" style={{ position: 'absolute', left: 0, top: 0, width: at.width, height: at.height, borderRadius: PREVIEW_RADIUS, pointerEvents: 'none' }} />}
            {player.id && player.started && <VideoSurface id={player.id} width={at.width} height={at.height} radius={PREVIEW_RADIUS} />}
            {!player.started && <Start busy />}
          </div>
          <div testId="video-viewer-bar" style={{ position: 'absolute', left: Math.round((window.width - bar) / 2), top: top + at.height + GAP, width: bar, height: BAR, display: 'flex', alignItems: 'center', paddingLeft: 10, paddingRight: 10, borderRadius: 14, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover }}>
            <Controls player={player} end={<>
              {reveal && <Action icon={N.folderOpen} label={showLabel()} testId="video-viewer-reveal" onPress={reveal} />}
              <Action icon={SHRINK} label="Close" testId="video-viewer-close" onPress={onClose} />
            </>} />
          </div>
        </div>
      </WebLayer.Provider>
    </div>
  </anchored>
}
