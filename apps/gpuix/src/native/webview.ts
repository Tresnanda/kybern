import { dlopen, FFIType, JSCallback, ptr } from 'bun:ffi'
import { appendFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import type { LayoutRect, RoundedLayoutClip } from './layout.ts'
import { spawnSync } from 'node:child_process'
import { linuxSandboxProbe, noteWebViewUnavailable, webViewSupport, type LinuxWebViewProbe, type WindowsHostState } from './webview-support.ts'
import { getUiZoom, subscribeUiZoom } from '../shell/uiZoom.ts'

export type WebEvent = { id: string; generation?: number; type: string; message?: string; url?: string; visible?: boolean; key?: string; modifiers?: { cmd: boolean; ctrl: boolean; alt: boolean; shift: boolean }; data?: Record<string, unknown>
  /** `outsidePress`: window points; `snapshot`: the PNG's pixel size. */
  x?: number; y?: number; width?: number; height?: number; path?: string; ok?: boolean; token?: number
  /** `video`: what the system's player is doing, with `width` and `height` once it knows the picture. */
  state?: 'playing' | 'paused' | 'waiting' | 'ended' | 'failed'; time?: number; duration?: number; muted?: boolean
  /** Linux browser UI Kybern draws (`WebPageUi.tsx`): `optionMenu` and `contextMenu` items. */
  items?: WebMenuItem[] }
/** A `<select>` option (`optionMenu`) or a WebKit context menu item (`contextMenu`, with its `index`). */
export type WebMenuItem = { label?: string; enabled?: boolean; selected?: boolean; group?: boolean; child?: boolean; index?: number; separator?: boolean }
/** The host library: `native/webview.m` on macOS, `native/webview-win` (WebView2) on Windows, `native/webview-linux.c` (WPE) on Linux. */
function libraryPath() {
  const name = process.platform === 'win32' ? 'kybern-webview.dll' : process.platform === 'linux' ? 'libkybern-webview.so' : 'kybern-webview.dylib'
  return process.env.KYBERN_GPUIX_RESOURCES ? path.join(process.env.KYBERN_GPUIX_RESOURCES, name) : fileURLToPath(new URL(`../../native/build/${name}`, import.meta.url))
}
/** Windows: the library is there and finds a WebView2 Runtime (`kybern_web_available`), read once at startup. */
function windowsHost(): WindowsHostState {
  const file = libraryPath()
  if (!existsSync(file)) return 'missing'
  try {
    const probe = dlopen(file, { kybern_web_available: { args: [], returns: FFIType.i32 } })
    const ready = probe.symbols.kybern_web_available() === 1
    probe.close()
    return ready ? 'ready' : 'runtime'
  } catch { return 'missing' }
}
/**
 * Decided once: without a host (Linux, Windows without the WebView2 Runtime, or `KYBERN_GPUIX_NO_WEBVIEW=1`) no library
 * stays loaded and every `webHost` call is a no-op. Linux: `linuxSandboxProbe` (pages never run unsandboxed).
 */
const linuxProbe: LinuxWebViewProbe = () => linuxSandboxProbe(libraryPath(), {
  env: process.env,
  exists: existsSync,
  bwrapWorks: bwrap => existsSync(bwrap) && spawnSync(bwrap, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { stdio: 'ignore', timeout: 5000 }).status === 0,
})
const SUPPORT = webViewSupport(process.platform, process.env, process.platform === 'win32' ? windowsHost : undefined, process.platform === 'linux' ? linuxProbe : undefined)
noteWebViewUnavailable(SUPPORT.reason, SUPPORT.message)
/** Linux draws documents in GPUIX's scene (`<websurface>`, `WebSurface.tsx`); macOS and Windows float native views over the window. */
const SURFACES = SUPPORT.available && process.platform === 'linux'
/** Where each document was last placed (window pixels), to anchor the menus Kybern draws for it on Linux. */
const placed = new Map<string, LayoutRect>()
let bridge: ReturnType<typeof load> | undefined, wake: JSCallback | undefined
let nextGeneration = 0
let pointerCaptures = 0
/** Documents that were created and not yet destroyed (the picker looks for the live visuals of a thread). */
const live = new Set<string>()
const listeners = new Set<(event: WebEvent) => void>()
const occlusions = new Map<number, { rect: LayoutRect; radius: number; dim: number; order: number; inputOnly: boolean }>()
/**
 * Interface zoom (#292): Kybern's layout is in content pixels, one OS point being `zoom` of them. macOS and Windows float
 * the page over the window in OS points, so what is sent there is multiplied by the zoom, a press position coming back is
 * divided by it, and the host zooms the page itself (WKWebView `pageZoom`, WebView2 `ZoomFactor`), so the wrapper's CSS
 * pixels stay content pixels. Linux paints the page inside GPUI's scene (`<websurface>`), already zoomed.
 */
const IN_OS_POINTS = process.platform !== 'linux'
const zoomFactor = () => (IN_OS_POINTS ? getUiZoom() : 1)
const zoomRect = (rect: LayoutRect, z: number): LayoutRect => (z === 1 ? rect : { x: rect.x * z, y: rect.y * z, width: rect.width * z, height: rect.height * z })
type PlaceArgs = Parameters<typeof webHost.place>
/** Each placed document's last placement, sent again when the zoom changes. */
const placements = new Map<string, PlaceArgs>()
let sentZoom = 1
/** Test seam for the on-screen checks: with `KYBERN_WEBVIEW_PLACE_LOG` set, every placement and hide is appended to that
 * file as a JSON line (content pixels), so a check can compare where a document was put with its placeholder's bounds. */
const PLACE_LOG = process.env.KYBERN_WEBVIEW_PLACE_LOG
const logPlacement = (entry: Record<string, unknown>) => { if (PLACE_LOG) try { appendFileSync(PLACE_LOG, JSON.stringify({ ...entry, at: Date.now() }) + '\n') } catch { /* The check reads what arrived. */ } }
function load(file: string) {
  return dlopen(file, {
    kybern_web_init: { args: [FFIType.ptr], returns: FFIType.void },
    kybern_web_next: { args: [], returns: FFIType.cstring },
    kybern_web_command: { args: [FFIType.ptr], returns: FFIType.void },
  })
}
let requestId = 0
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
/** One native request, answered by a `frameResult` or `snapshot` event with its `rid`. */
function request(rid: string, send: () => void, timeoutMs = 8000): Promise<unknown> {
  if (!SUPPORT.available) return Promise.reject(new Error("This page can't run here because Kybern has no embedded web view on this platform yet."))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(rid); reject(new Error('The page did not answer. Reload it and try again.')) }, timeoutMs)
    pending.set(rid, { resolve, reject, timer })
    try { send() } catch (error) { clearTimeout(timer); pending.delete(rid); reject(error as Error) }
  })
}
function settle(event: WebEvent) {
  const rid = (event as WebEvent & { rid?: string }).rid, entry = rid ? pending.get(rid) : undefined
  if (!rid || !entry) return
  pending.delete(rid); clearTimeout(entry.timer)
  const raw = event as WebEvent & { ok?: boolean; value?: unknown; path?: string; width?: number; height?: number }
  if (raw.ok) entry.resolve(event.type === 'snapshotRect' ? { path: raw.path, width: raw.width, height: raw.height } : raw.value)
  else entry.reject(new Error(event.message || 'The page could not do that.'))
}
function initialize() {
  if (bridge) return
  const file = libraryPath()
  if (!existsSync(file)) throw Error('Build the embedded preview host with bun native/build-webview.ts, then reopen Kybern.')
  const loaded = load(file)
  wake = new JSCallback(() => {
    for (;;) {
      const raw = loaded.symbols.kybern_web_next()
      if (!raw) break
      const event = JSON.parse(String(raw)) as WebEvent
      if (event.type === 'outsidePress' && IN_OS_POINTS) { const z = getUiZoom(); if (event.x !== undefined) event.x /= z; if (event.y !== undefined) event.y /= z }
      if (event.type === 'frameResult' || event.type === 'snapshotRect') settle(event)
      if (PLACE_LOG && event.type === 'probe' && event.data?.frame) logPlacement({ id: event.id, native: event.data })
      for (const listener of listeners) { try { listener(event) } catch (e) { console.error('[webview]', e) } }
    }
  }, { args: [], returns: FFIType.void, threadsafe: true })
  loaded.symbols.kybern_web_init(wake.ptr); bridge = loaded
  // With the placement log on (checks only), macOS also reports where each shown document's view is and where Core Animation
  // draws it, five times a second (`webview.m` `probe`): what JS sent is not proof that the page moved (#476).
  if (PLACE_LOG && process.platform === 'darwin') setInterval(() => { for (const [id, args] of placements) if (args[4]) command({ op: 'probe', id }) }, 200).unref?.()
  sentZoom = zoomFactor()
  if (sentZoom !== 1) command({ op: 'zoom', id: '', zoom: sentZoom })
  for (const [layer, value] of occlusions) sendOcclusion(layer, value)
  if (pointerCaptures) command({ op: 'capture', id: '', active: true })
}
function sendOcclusion(layer: number, value: { rect: LayoutRect; radius: number; dim: number; order: number; inputOnly: boolean }) {
  const z = zoomFactor()
  command({ op: 'occlusion', id: '', layer, ...value, rect: zoomRect(value.rect, z), radius: value.radius * z })
}
// A zoom change moves every page: the host zooms them, then each placement and occlusion is sent again in OS points.
subscribeUiZoom(() => {
  const z = zoomFactor()
  if (!bridge || z === sentZoom) return
  sentZoom = z
  command({ op: 'zoom', id: '', zoom: z })
  for (const args of [...placements.values()]) webHost.place(...args)
  for (const [layer, value] of occlusions) sendOcclusion(layer, value)
})
function command(fields: Record<string, unknown>) {
  if (!SUPPORT.available) return
  initialize()
  const bytes = Buffer.from(JSON.stringify(fields) + '\0')
  bridge!.symbols.kybern_web_command(ptr(bytes))
}

/** Trusted wrapper, opaque sandboxed child. No bearer token or native bridge is
 * exposed to the child. The daemon supplies the child's actual CSP. `send` is WKWebView's message API; on Windows the
 * host defines it in the wrapper over `chrome.webview.postMessage` (`native/webview-win/src/host.rs`).
 * Windows and Linux leave out `allow-modals`: on Windows it is what keeps `print()` from opening WebView2's print UI, and
 * alert, confirm and prompt then return at once, as they do in a WKWebView without a UI delegate; Linux answers them at
 * once too (`on_script_dialog` in `webview-linux.c`), so no page can open a Kybern dialog. */
export function webDocument(url: string, kind: 'file' | 'server' | 'visual', platform: NodeJS.Platform = process.platform) {
  const parsed = new URL(url)
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw Error('Invalid preview address')
  const modals = platform === 'win32' || platform === 'linux' ? '' : ' allow-modals'
  const sandbox = kind === 'visual' ? 'allow-scripts' : kind === 'file' ? `allow-scripts allow-forms${modals}` : `allow-scripts allow-same-origin allow-forms${modals} allow-downloads`
  // A Preview page may go fullscreen the way it would in a browser (a video, a slide deck); a transcript visual never does.
  const fullscreen = kind === 'visual' ? '' : ' allow="fullscreen" allowfullscreen'
  const value = JSON.stringify(url).replaceAll('<', '\\u003c')
  return `<!doctype html><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}iframe{border:0;position:absolute;transform-origin:0 0;width:100%;height:100%}</style><iframe sandbox="${sandbox}" referrerpolicy="no-referrer"${fullscreen}></iframe><script>
  const frame=document.querySelector('iframe'), send=data=>window.webkit.messageHandlers.kybern.postMessage(data);
  let visible=true, theme, last='';
  function post(force=false){const data={kind:'kybern-visual-host',visible,theme};const key=JSON.stringify(data);if(force||key!==last){last=key;frame.contentWindow?.postMessage(data,'*');frame.contentWindow?.postMessage({type:'kybern-preview-visibility',visible},'*')}}
  window.kybernVisible=value=>{visible=value;post()};window.kybernTheme=value=>{theme=value;document.documentElement.style.background=value.variables?.['--background']||'transparent';document.documentElement.style.colorScheme=value.appearance==='light'?'light':'dark';post()};
  window.kybernLayout=(w,h,scale,left,top)=>{Object.assign(frame.style,{width:w+'px',height:h+'px',transform:'translate('+left+'px,'+top+'px) scale('+scale+')'})};
  window.kybernSend=data=>frame.contentWindow?.postMessage(data,'*');
  window.kybernCommand=action=>{if(action==='reload')frame.src=frame.src;else if(action==='back'||action==='forward')frame.contentWindow.postMessage({type:'go',delta:action==='back'?-1:1},'*')};
  window.addEventListener('message',event=>{if(event.source!==frame.contentWindow||!event.data||typeof event.data!=='object')return;if(event.data.kind==='kybern-visual-link'&&!navigator.userActivation?.isActive)return;send(event.data)});
  ${kind === 'visual' ? "frame.addEventListener('mouseenter',()=>send({kind:'kybern-visual-hover',value:true}));frame.addEventListener('mouseleave',()=>send({kind:'kybern-visual-hover',value:false}));" : ''}
  frame.onload=()=>{post(true);send({kind:'loaded'})};frame.src=${value};
  </script>`
}

/** An MCP App's trusted wrapper (T3 Code's `McpAppFrame.tsx` and `mcpAppDocumentLink.ts`): the child runs sandboxed without
 * `allow-same-origin`, and the bridge is bound to the child's first document by the private port its first script sends
 * (`crates/kybern-daemon/src/mcp_apps.rs` `served_document`). A message counts only once that document answers over the port,
 * so a page the frame navigated to can never speak for the app; a second load stops the app. Each message carries whether a
 * press in the app is what produced it (`pressed`), which gates `ui/open-link`. */
export function mcpDocument(url: string, allow = '') {
  const parsed = new URL(url)
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw Error('Invalid preview address')
  const value = JSON.stringify(url).replaceAll('<', '\\u003c')
  const features = JSON.stringify(allow.replace(/[^a-z; -]/g, '')).replaceAll('<', '\\u003c')
  return `<!doctype html><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}iframe{border:0;position:absolute;transform-origin:0 0;width:100%;height:100%}</style><iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"></iframe><script>
  const frame=document.querySelector('iframe'), send=data=>window.webkit.messageHandlers.kybern.postMessage(data);
  frame.setAttribute('allow', ${features});
  let link=null, probe=0, loads=0; const waiting=new Map();
  window.kybernVisible=()=>{};window.kybernTheme=value=>{document.documentElement.style.colorScheme=value.appearance==='light'?'light':'dark'};
  window.kybernLayout=(w,h,scale,left,top)=>{Object.assign(frame.style,{width:w+'px',height:h+'px',transform:'translate('+left+'px,'+top+'px) scale('+scale+')'})};
  window.kybernMcp=message=>{if(link)link.postMessage({message,origin:location.origin})};
  window.kybernSend=()=>{};window.kybernCommand=()=>{};
  window.addEventListener('message',event=>{
    if(event.source===null||event.source!==frame.contentWindow||link===false)return;
    if(link===null){const port=event.data&&event.data.kybern==='kybern-mcp-app-document'?event.ports[0]:null;if(!port){link=false;send({kind:'kybern-mcp-missing'});return}
      link=port;port.onmessage=reply=>{const id=reply.data&&reply.data.alive;if(typeof id!=='number'||!waiting.has(id))return;const item=waiting.get(id);waiting.delete(id);send({kind:'kybern-mcp',message:item.message,pressed:item.pressed})};return}
    if(waiting.size>=256)return;
    const pressed=!!(navigator.userActivation&&navigator.userActivation.isActive)&&document.activeElement===frame;
    waiting.set(probe,{message:event.data,pressed});link.postMessage({alive:probe});probe++});
  frame.addEventListener('mouseenter',()=>send({kind:'kybern-visual-hover',value:true}));frame.addEventListener('mouseleave',()=>send({kind:'kybern-visual-hover',value:false}));
  frame.onload=()=>{loads++;if(loads>1){if(link)link.close();link=false;frame.remove();send({kind:'kybern-mcp-navigated'});return}send({kind:'loaded'})};frame.src=${value};
  </script>`
}

export const webHost = {
  /** False where no embedded web view exists: callers check this and draw their fallback instead of catching errors. */
  available: SUPPORT.available,
  /** Why it is unavailable (`platform`, `disabled` by `KYBERN_GPUIX_NO_WEBVIEW`, Windows `runtime` or `missing`, Linux `sandbox`), else null. */
  unavailableReason: SUPPORT.reason,
  /** Linux: the companion's path, for `<websurface lib>` (the element shares the library bun loaded); null elsewhere. */
  surfaceLibrary: SURFACES ? libraryPath() : null,
  /** The window rect a document was last placed at (Linux menus anchor to it). */
  placement(id: string): LayoutRect | undefined { return placed.get(id) },
  /** A trusted, never-placed document with no child frame (the Mermaid renderer): script runs, the page is not shown. */
  createDocument(id: string, html: string) {
    const generation = ++nextGeneration
    command({ op: 'create', id, category: 'renderer', generation, allowedOrigins: [], html })
    return generation
  },
  /** A trusted document that is placed and has no child frame: a remote screen (`remote/stream/page.html`). It takes the keyboard and
   *  plays sound without a press of its own, and none of its contents comes from elsewhere but as pictures. */
  createScreen(id: string, html: string) {
    const generation = ++nextGeneration
    command({ op: 'create', id, category: 'screen', generation, allowedOrigins: [], html })
    return generation
  },
  /** `trust`: the one certificate a Fast preview's `https://localhost` origin presents (ADE-116). The host accepts exactly it,
   *  (macOS by SHA-256 of the DER for its exact origin; Windows by PEM for its exact origin, remembered per host in the
   *  document's own InPrivate profile; Linux by PEM for its host, for every web view of the process: WPE has no narrower exception);
   *  every other TLS error fails. */
  create(id: string, url: string, kind: 'file' | 'server' | 'visual' | 'mcp', trust?: { sha256: string; pem: string }, allow?: string) {
    const generation = ++nextGeneration
    if (!SUPPORT.available) return generation
    const origin = new URL(url), pinned = trust && origin.protocol === 'https:' && ['localhost', '127.0.0.1'].includes(origin.hostname)
    command({ op: 'create', id, category: kind === 'visual' || kind === 'mcp' ? 'visual' : 'preview', generation, allowedOrigins: [origin.origin], html: kind === 'mcp' ? mcpDocument(url, allow) : webDocument(url, kind),
      ...(pinned ? { trustedCertificates: [trust.sha256.toLowerCase()], trustedCertificatePems: [trust.pem] } : {}) })
    live.add(id)
    return generation
  },
  /**
   * `slot` names the placeholder showing the document and `slotRect` its box (default `rect`): on Linux the page is
   * painted by that placeholder's `<websurface slot>` at `rect` relative to it, so it follows the placeholder in the
   * same frame while scrolling, under GPUI's own clips and popups.
   */
  place(id: string, rect: LayoutRect, clip: LayoutRect, logical: { width: number; height: number; scale: number; left: number; top: number; radius?: number; roundedClips?: RoundedLayoutClip[] | null; slot?: string; slotRect?: LayoutRect }, visible = true, layer = 0) {
    if (!bridge) return
    logPlacement({ id, rect, clip, visible })
    placed.set(id, rect)
    placements.set(id, [id, rect, clip, logical, visible, layer])
    const slot = logical.slotRect ?? rect
    // OS points on macOS and Windows (`zoomFactor`); the layout script and the Linux slot offsets stay in content pixels.
    const z = zoomFactor()
    command({ op: 'place', id, x: clip.x * z, y: clip.y * z, width: clip.width * z, height: clip.height * z, offsetX: (rect.x - clip.x) * z, offsetY: (rect.y - clip.y) * z, logicalWidth: rect.width * z, logicalHeight: rect.height * z, visible,
      layer, radius: (logical.radius ?? 0) * z, roundedClips: z === 1 ? logical.roundedClips ?? [] : (logical.roundedClips ?? []).map(shape => shape.map(value => value * z)), layout: `window.kybernLayout?.(${[logical.width, logical.height, logical.scale, logical.left, logical.top].join(',')})`,
      slot: logical.slot ?? '', frameX: rect.x - slot.x, frameY: rect.y - slot.y })
  },
  hide(id: string) { const last = placements.get(id); if (last) last[4] = false; if (PLACE_LOG && bridge) logPlacement({ id, visible: false }); if (bridge) command({ op: 'hide', id }) },
  /** Give the keyboard back to GPUI if a document holds it (`native/webview.m` `releaseFocus`); otherwise nothing. */
  releaseFocus() { if (bridge) command({ op: 'release', id: '' }) },
  /** Test seam: the document layer's presented opacity and scale, as a `probe` event. */
  probe(id: string) { if (bridge) command({ op: 'probe', id }) },
  /**
   * Fade and scale the document with its host (N3): Core Animation runs the curve, so the app presents no frames for it.
   * `from` starts an entrance; without it the document eases from what is on screen. `origin` is fractions of its box.
   */
  present(id: string, to: { opacity: number; scale?: number }, motion: { from?: { opacity?: number; scale?: number }; duration?: number; ease?: readonly number[]; origin?: [number, number] } = {}) {
    if (!bridge) return
    command({ op: 'present', id, opacity: to.opacity, scale: to.scale ?? 1, duration: motion.duration ?? 0, ease: motion.ease ? [...motion.ease] : undefined, originX: motion.origin?.[0] ?? 0.5, originY: motion.origin?.[1] ?? 0.5,
      ...(motion.from?.opacity !== undefined ? { fromOpacity: motion.from.opacity } : {}), ...(motion.from?.scale !== undefined ? { fromScale: motion.from.scale } : {}) })
  },
  /** The videos the host plays itself with the system's own player, no page around them: AVFoundation (macOS, no WebM) or
   *  the media engine (Windows). None on Linux. */
  videoTypes: !SUPPORT.available || process.platform === 'linux' ? [] : ['video/mp4', 'video/quicktime', ...(process.platform === 'win32' ? ['video/webm'] : [])] as string[],
  /** The companion's path, for `<videosurface lib>`: the element takes a video's frames from the library bun loaded. Null where
   *  the host plays none. */
  videoLibrary: SUPPORT.available && process.platform !== 'linux' ? libraryPath() : null,
  /** A paused video at a loopback address, until `destroy`; `video` events say what it does. It is no view and no document: it has
   *  no place, and only `VideoSurface` shows it. */
  createVideo(id: string, url: string, mime: string) {
    const generation = ++nextGeneration
    command({ op: 'videoCreate', id, generation, url, mime })
    return generation
  },
  playVideo(id: string) { if (bridge) command({ op: 'video', id, action: 'play' }) },
  pauseVideo(id: string) { if (bridge) command({ op: 'video', id, action: 'pause' }) },
  muteVideo(id: string, muted: boolean) { if (bridge) command({ op: 'video', id, action: 'mute', muted }) },
  /** `exact`: that very frame (a release), else the nearest one that is quick to show (a drag). */
  seekVideo(id: string, time: number, exact: boolean) { if (bridge) command({ op: 'video', id, action: 'seek', time, exact }) },
  /** One frame of a video, saved to `path` as a JPEG at most `width` wide. */
  videoPoster(url: string, mime: string, path: string, width: number): Promise<{ width: number; height: number; duration: number }> {
    const rid = String(++requestId)
    return request(rid, () => command({ op: 'poster', id: '', rid, url, mime, path, width }), 20_000) as Promise<{ width: number; height: number; duration: number }>
  },
  post(id: string, script: string) { command({ op: 'post', id, script }) },
  /** A message to the page (`bootstrap.js`: `kybern-visual-click`, `kybern-visual-lock`, `kybern-visual-select`). */
  send(id: string, data: Record<string, unknown>) { command({ op: 'post', id, script: `window.kybernSend?.(${JSON.stringify(data)})` }) },
  /** A JSON-RPC message to an MCP App, over the port its document handed the wrapper (`mcpDocument`). */
  sendMcp(id: string, message: unknown) { command({ op: 'post', id, script: `window.kybernMcp?.(${JSON.stringify(message).replaceAll('<', '\\u003c')})` }) },
  /** The document as it looks now, written to `path` as a PNG; answered by a `snapshot` event with the same `token`. */
  snapshot(id: string, path: string, token: number) { command({ op: 'snapshot', id, path, token }) },
  theme(id: string, theme: unknown) { command({ op: 'post', id, script: `window.kybernTheme?.(${JSON.stringify(theme)})` }) },
  navigate(id: string, url: string) { command({ op: 'navigate', id, url }) },
  action(id: string, action: 'reload' | 'back' | 'forward' | 'stop') { command({ op: 'action', id, action }) },
  destroy(id: string) { live.delete(id); placed.delete(id); placements.delete(id); if (bridge) command({ op: 'destroy', id }) },
  /** Linux: answer a page's `<select>` (`optionMenu` event) with an item index, or -1 to dismiss. */
  optionMenu(id: string, index: number) { if (bridge) command({ op: 'optionMenu', id, index }) },
  /** Linux: run a context menu item (`contextMenu` event) by its `index`, or -1 to dismiss. */
  contextMenu(id: string, index: number) { if (bridge) command({ op: 'contextMenu', id, index }) },
  /** Ids of the documents that exist now (created, not destroyed). */
  documents(): string[] { return [...live] },
  /** Give the document the keyboard (picking: Esc is read by the page). */
  focus(id: string) { if (bridge) command({ op: 'focus', id }) },
  /**
   * Run `script` in the page's frame in Kybern's isolated world (`native/webview.m` `frame`): the page shares the DOM but cannot
   * reach this script's globals. Resolves with the script's JSON value; rejects when the page has not loaded or the script throws.
   */
  frame(id: string, script: string): Promise<unknown> {
    const rid = String(++requestId)
    return request(rid, () => command({ op: 'frame', id, script, rid }))
  },
  /** A PNG of a rectangle of the page (CSS pixels in the page's viewport) saved to `path`, which must be under the temp folder. */
  snapshotRect(id: string, rect: { x: number; y: number; width: number; height: number }, path: string): Promise<{ path: string; width: number; height: number }> {
    const rid = String(++requestId)
    return request(rid, () => command({ op: 'snapshotRect', id, rid, path, ...rect })) as Promise<{ path: string; width: number; height: number }>
  },
  capturePointer() {
    if (++pointerCaptures === 1 && bridge) command({ op: 'capture', id: '', active: true })
    let live = true
    return () => { if (!live) return; live = false; if (--pointerCaptures === 0 && bridge) command({ op: 'capture', id: '', active: false }) }
  },
  occlusion(layer: number, rect: LayoutRect | null, radius = 0, dim = 0, order = layer, inputOnly = false) {
    if (rect) occlusions.set(layer, { rect, radius, dim, order, inputOnly }); else occlusions.delete(layer)
    if (bridge) { const z = zoomFactor(); command({ op: 'occlusion', id: '', layer, rect: rect ? zoomRect(rect, z) : rect, radius: radius * z, dim, order, inputOnly }) }
  },
  subscribe(listener: (event: WebEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
}
