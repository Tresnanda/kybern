// The app for `video.check.ts`. Where there is no native player (Linux) a stand-in says what one would, so the
// controls run everywhere; on macOS and Windows with `VIDEO_NATIVE=1` the real one plays.
import { setVideoEngine, type VideoEngine } from './videoPlayer.ts'
import type { WebEvent } from '../native/webview.ts'

if (process.env.VIDEO_NATIVE !== '1') {
  const listeners = new Set<(event: WebEvent) => void>(), players = new Map<string, { generation: number; state: WebEvent['state']; time: number; muted: boolean }>()
  const DURATION = 12
  let generation = 0
  const tell = (id: string) => { const p = players.get(id); if (p) for (const listener of [...listeners]) listener({ id, type: 'video', generation: p.generation, state: p.state, time: p.time, duration: DURATION, muted: p.muted, width: 1280, height: 720 }) }
  const change = (id: string, next: Partial<{ state: WebEvent['state']; time: number; muted: boolean }>) => { const p = players.get(id); if (p) { Object.assign(p, next); tell(id) } }
  let last = Date.now()
  // By the clock, not by the tick: a software-drawn window makes timers late.
  setInterval(() => { const now = Date.now(), passed = (now - last) / 1000; last = now; for (const [id, p] of players) if (p.state === 'playing') change(id, p.time + passed >= DURATION ? { time: DURATION, state: 'ended' } : { time: p.time + passed }) }, 100)
  const engine: VideoEngine = {
    videoTypes: ['video/mp4'],
    createVideo(id) { players.set(id, { generation: ++generation, state: 'paused', time: 0, muted: false }); return generation },
    playVideo(id) { const p = players.get(id); setTimeout(() => change(id, { state: 'playing', ...(p?.state === 'ended' ? { time: 0 } : {}) }), p?.time ? 0 : Number(process.env.VIDEO_OPENS_IN ?? 50)) },
    pauseVideo(id) { change(id, { state: 'paused' }) },
    muteVideo(id, muted) { change(id, { muted }) },
    seekVideo(id, time) { change(id, { time, ...(players.get(id)?.state === 'ended' ? { state: 'paused' } : {}) }) },
    destroy(id) { players.delete(id) },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  setVideoEngine(engine)
}
if (process.env.VIDEO_LOG === '1') {
  const { webHost } = await import('../native/webview.ts')
  webHost.subscribe(e => { if (e.id.startsWith('video:') && e.type !== 'visibility') console.error('[video]', Math.round(performance.now()), e.id.slice(-4), e.type, e.state ?? '', e.time?.toFixed(2) ?? '', e.message ?? '') })
}
// `VIDEO_RELAY=1`: pages through the loopback relay, as the videos of a thread on another machine come.
if (process.env.VIDEO_RELAY === '1') {
  const { KybernClient } = await import('../../../../packages/kybern-client/src/client.ts')
  const { openRelay } = await import('../preview/relay.ts')
  KybernClient.prototype.openPage = function (path) { const base = this.endpoint.url.replace(/^ws/, 'http').replace(/\/ws$/, ''); return openRelay(`${base}${path}`, base) }
}
await import('../main.tsx')
// A notice as tall as they get, once the check asks for one with this file. After the app: it picks the native addon.
if (process.env.VIDEO_NOTICE) {
  const { existsSync, rmSync } = await import('node:fs'), { toast } = await import('../shell/toasts.tsx')
  setInterval(() => { if (existsSync(process.env.VIDEO_NOTICE!)) { rmSync(process.env.VIDEO_NOTICE!); toast.info('The recording is ready', { description: 'It runs for twelve seconds and has sound. '.repeat(10), duration: 6000 }) } }, 200)
}
