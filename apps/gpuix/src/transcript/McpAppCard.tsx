// An MCP App (SEP-1865) in the thread, in place of the tool call that opened it — T3 Code's `McpAppFrame.tsx` on Kybern's
// visuals host. The app's page is the daemon's snapshot of its `ui://` document, served once per frame ticket with the
// app's own CSP (`crates/kybern-daemon/src/mcp_apps.rs`) inside the trusted wrapper (`native/webview.ts` `mcpDocument`).
// Its JSON-RPC goes through the shared host (`packages/kybern-client/src/mcpApps.ts`) with T3's consent rules; tool calls
// and reads reach the thread's live session through `threads.mcp_apps.*`, which never starts one, so an app whose session
// ended stays viewable and says it is view only. The figure is borderless like a visual unless the app prefers a border,
// as tall as the app reports (80–2,000 px), and follows the theme through `ui/notifications/host-context-changed`.
// It is live only while on screen (`liveSlot`), like a row T3's virtualised timeline unmounts; full screen keeps its row
// mounted. A dialog that asks the person returns the app inline and hides the page so the question stays on top.
// `ui/request-display-mode` takes it full screen (T3's rules: only from a press in the app, never while the thread or Kybern
// is asking something, one app at a time): the same live document moves into the full-screen viewer, so it keeps its state.
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { DashboardSquare01Icon } from '@hugeicons/core-free-icons'
import type { Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import {
  clampMcpAppHeight, makeMcpAppHost, mcpAppAllowAttribute, mcpAppConsent, mcpAppStyleVariables, mcpAppToolResult,
  MCP_APP_DEFAULT_HEIGHT, MCP_APP_MAX_HEIGHT, McpAppRefusal, type McpAppAsk, type McpAppDisplayMode, type McpAppHost, type McpAppHostContext,
} from '../../../../packages/kybern-client/src/mcpApps.ts'
import { errorMessage } from '../../../../packages/kybern-client/src/problem.ts'
import { callThread, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Dialog, Tip, useDialogClose } from '../nav/overlay.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { problemSentence } from '../problems/sentence.ts'
import { T } from './glyphs.ts'
import { useTranscriptRowLease } from './Window.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { ProblemState } from '../kit/Problem.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { glyph, Icon } from '../icons.tsx'
import { webHost } from '../native/webview.ts'
import { launchBrowser } from '../preview/browser.ts'
import { saveAppFile } from '../platform/files.ts'
import { sendToThread } from '../composer/store.ts'
import { useChatHidden } from '../tabs/hidden.ts'
import { useNav } from '../nav/store.ts'
import { observeElementBounds } from '../native/layout.ts'
import { webDocumentEnter } from '../motion/kit.tsx'
import { hydrateToolOutput } from './store.ts'
import { claimDoc, docState, dropDoc, listenDoc, liveSlot, markDocReady, mcpDocId, releaseDoc, reloadDoc, subscribeDocs, themeDoc, type DocSource } from './visualDocs.ts'
import { figureTheme, VisualSlot } from './Visual.tsx'
import { visualMode } from './visualFallback.ts'

type ToolBlock = Extract<Block, { kind: 'tool' }>
const APP = glyph(DashboardSquare01Icon)
const LIVE = visualMode(webHost.available) === 'live'
/** Each app's last reported height, so a remount keeps the figure's size. */
const heights = new Map<string, number>()

/** The app that is full screen now, if any: one at a time. */
let fullscreenApp: string | null = null
/** The daemon's words when the thread's session is gone (`orchestrator/mcp_apps.rs` `SESSION_STOPPED`). */
const SESSION_STOPPED = 'session has ended'

type Asking = { request: McpAppAsk; resolve: (yes: boolean) => void }
/** Why the app is not running in place. */
type Stopped = null | 'navigated' | 'closed'

function useDocReady(id: string) {
  return useSyncExternalStore(subscribeDocs, () => { const d = docState(id); return d ? `${d.owner ?? ''}|${d.ready ? 1 : 0}|${d.error ? 1 : 0}` : '' })
}

/** The question for each kind of request, worded for the person: what the app wants, then the app's own words. */
function question(ask: McpAppAsk): { title: string; action: string } {
  switch (ask.kind) {
    case 'tool': return { title: `Allow ${ask.server} to run ${ask.tool}?`, action: 'Run tool' }
    case 'message': return { title: `Send this message from ${ask.server}?`, action: 'Send message' }
    case 'download': return { title: `Save files from ${ask.server}?`, action: 'Save' }
  }
}
const clip = (text: string, max = 600) => (text.length > max ? `${text.slice(0, max)}…` : text)

export const McpAppCard = memo(function McpAppCard({ block, threadId }: { block: ToolBlock; threadId: ThreadId }) {
  const app = block.mcpApp!
  const t = useTheme(), renderer = useGpuixRequired()
  const id = mcpDocId(threadId, block.call.id)
  const theme = useMemo(() => figureTheme(t), [t])
  const status = useApp(s => s.open.thread?.id === threadId ? s.open.thread.status : null)
  const raw = useDocReady(id)
  const [owner, readyFlag, errorFlag] = raw.split('|')
  const inline = owner === 'inline', ready = readyFlag === '1', failed = errorFlag === '1'
  const [height, setHeight] = useState(() => heights.get(id) ?? MCP_APP_DEFAULT_HEIGHT)
  const [width, setWidth] = useState(0)
  const [wanted, setWanted] = useState(false)
  const [asking, setAsking] = useState<Asking | null>(null)
  const [stopped, setStopped] = useState<Stopped>(null)
  /** Whether the thread's session can run the app's requests (unknown until the first answer). */
  const [connected, setConnected] = useState<boolean | null>(null)
  const [toolDefinition, setToolDefinition] = useState<unknown>(undefined)
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>('inline')
  const [viewer, setViewer] = useState({ width: 0, height: 0 })
  const fullscreen = displayMode === 'fullscreen'
  const figure = useRef<{ id: number } | null>(null)
  const host = useRef<McpAppHost | null>(null)
  const pressed = useRef(false)
  const hidden = useChatHidden()
  const shown = useNav(state => state.page === 'home' && !state.settingsOpen) && !hidden
  const canLive = LIVE && shown && !stopped
  // Full screen keeps its row mounted and the app live wherever the row scrolled to (T3 pins the row in its list).
  useTranscriptRowLease(fullscreen)
  const active = (wanted || fullscreen) && canLive
  const source: DocSource = { kind: 'mcp', toolCallId: block.call.id, allow: mcpAppAllowAttribute(app) }

  // Live values the host reads without being rebuilt (a rebuild would lose the app's session).
  const live = useRef({ theme, width, status, toolDefinition, displayMode, viewer, asking: false })
  live.current = { theme, width, status, toolDefinition, displayMode, viewer, asking: asking !== null }

  // The tool's definition, for `hostContext.toolInfo`; a failure means the session cannot serve the app now.
  const probe = () => void callThread(threadId, 'threads.mcp_apps.tool', { thread_id: threadId, tool_call_id: block.call.id, name: app.tool })
    .then(info => { setConnected(true); setToolDefinition(info.tool ?? undefined) }, () => setConnected(false))
  useEffect(probe, [threadId, block.call.id, status === 'running'])
  // The app's own result is part of what it shows; fetch an omitted one.
  useEffect(() => { if (block.outputOmitted) void hydrateToolOutput(threadId, block) }, [threadId, block.outputOmitted])

  // Live while on screen, like a visual.
  const slot = useRef<ReturnType<typeof liveSlot> | null>(null)
  useEffect(() => { const claim = liveSlot(id, setWanted); slot.current = claim; return () => { claim.release(); slot.current = null } }, [id])
  useEffect(() => {
    if (figure.current === null) return
    return observeElementBounds(renderer, figure.current.id, e => {
      const r = e.rect
      if (r) setWidth(w => Math.abs(w - r.width) < 1 ? w : Math.round(r.width))
      slot.current?.update(r && e.clippedRect ? Math.max(0, e.clippedRect.height) : 0)
    })
  }, [renderer, id])

  // One host per document: made when the card claims the document, dropped with it.
  useEffect(() => {
    if (!active) return
    pressed.current = false
    const hostContext = (): McpAppHostContext => ({
      theme: live.current.theme.appearance === 'light' ? 'light' : 'dark',
      styles: { variables: mcpAppStyleVariables(live.current.theme.variables) },
      displayMode: live.current.displayMode,
      availableDisplayModes: ['inline', 'fullscreen'],
      // Full screen is a fixed box the app must fit; inline, the figure grows to the height the app reports.
      containerDimensions: live.current.displayMode === 'fullscreen'
        ? { width: live.current.viewer.width, height: live.current.viewer.height }
        : { width: live.current.width, maxHeight: MCP_APP_MAX_HEIGHT },
      platform: 'desktop',
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      userAgent: 'kybern',
      deviceCapabilities: { touch: false, hover: true },
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      ...(live.current.toolDefinition === undefined ? {} : { toolInfo: { tool: live.current.toolDefinition } }),
    })
    // The app hears why its request failed, in the daemon's words (T3 passes its request errors through).
    const request = async <T,>(run: () => Promise<T>): Promise<T> => {
      try { return await run() } catch (error) {
        if (error instanceof McpAppRefusal) throw error
        if (errorMessage(error).includes(SESSION_STOPPED)) setConnected(false)
        throw new McpAppRefusal(problemSentence(error, { action: 'finish the app’s request' }))
      }
    }
    const scope = { thread_id: threadId, tool_call_id: block.call.id }
    const consent = mcpAppConsent({
      app,
      toolInfo: name => request(() => callThread(threadId, 'threads.mcp_apps.tool', { ...scope, name })),
      call: (name, args) => request(() => callThread(threadId, 'threads.mcp_apps.call', { ...scope, name, arguments: args as never })),
      read: uri => request(() => callThread(threadId, 'threads.mcp_apps.read', { ...scope, uri })),
      // The app returns inline first, so the question shows over the thread.
      ask: req => new Promise<boolean>(resolve => { setDisplayMode('inline'); setAsking({ request: req, resolve }) }),
      pressedInApp: () => pressed.current,
      openUrl: url => void launchBrowser(url).catch(() => {}),
      send: text => sendToThread(threadId, { parts: [{ type: 'text', text }] }, live.current.status === 'running' ? 'queue' : 'send'),
      setContext: context => request(() => callThread(threadId, 'threads.mcp_apps.context', { ...scope, content: (context.content ?? null) as never, structured_content: (context.structuredContent ?? null) as never })).then(() => {}),
      save: async file => { await saveAppFile(renderer, file.name, file.bytes) },
    })
    const made = makeMcpAppHost({
      app, hostVersion: 'kybern', post: message => webHost.sendMcp(id, message), hostContext,
      requestDisplayMode: async mode => {
        const current = live.current.displayMode
        if (mode === 'fullscreen' && (!pressed.current || live.current.asking || live.current.status === 'awaiting-approval' || (fullscreenApp !== null && fullscreenApp !== id))) return current
        setDisplayMode(mode)
        return mode
      },
      onRequestTeardown: () => {
        if (live.current.displayMode === 'fullscreen') { setDisplayMode('inline'); return }
        void made.teardown().then(() => { if (host.current === made) setStopped('closed') })
      },
      onSizeChanged: size => {
        // Full screen is a fixed box: its height says nothing about the inline figure.
        if (size.height === undefined || live.current.displayMode === 'fullscreen') return
        const next = clampMcpAppHeight(size.height)
        heights.set(id, next); setHeight(next)
        markDocReady(id)
      },
      ...consent,
    })
    host.current = made
    const wasReady = docState(id)?.ready
    claimDoc(threadId, app.id, 'inline', live.current.theme, source)
    if (wasReady) webDocumentEnter(id, webHost.present)
    // An app that never reports a size (an error before its first layout) still shows after a moment.
    const fallback = setTimeout(() => { if (!docState(id)?.error) markDocReady(id) }, 1500)
    const stop = listenDoc(id, message => {
      if (message.kind === 'mcp') { pressed.current = message.pressed; made.receive(message.message); return }
      if (message.kind === 'navigated') { made.dispose(); setStopped('navigated'); return }
      if (message.kind === 'ready') webDocumentEnter(id, webHost.present)
    })
    return () => {
      clearTimeout(fallback); stop()
      if (host.current === made) host.current = null
      void made.teardown()
      dropDoc(id)
    }
  }, [active, id])

  // Full screen moves the same document into the viewer, and back inline when it ends.
  useEffect(() => {
    if (!fullscreen || !docState(id)) return
    fullscreenApp = id
    const move = (owner: 'inline' | 'modal') => {
      const wasReady = docState(id)?.ready
      claimDoc(threadId, app.id, owner, live.current.theme, source)
      if (wasReady) webDocumentEnter(id, webHost.present)
    }
    move('modal')
    return () => {
      if (fullscreenApp === id) fullscreenApp = null
      // A card that unmounted already dropped the document; only a live one comes back inline.
      if (!docState(id)) return
      releaseDoc(id, 'modal')
      move('inline')
    }
  }, [fullscreen, id])
  // The thread asking for approval takes the app out of full screen, so the question is seen.
  useEffect(() => { if (status === 'awaiting-approval') setDisplayMode('inline') }, [status])

  // The call's input and result reach the app once it has initialized.
  const result = useMemo(() => mcpAppToolResult(block.output), [block.output])
  useEffect(() => { host.current?.setToolCall({ arguments: block.call.input, result }) }, [host.current, block.call.input, result, ready])
  // Theme and width changes reach a live app at once.
  useEffect(() => { themeDoc(id, theme); host.current?.updateHostContext() }, [id, theme, width, toolDefinition, displayMode, viewer])

  const answer = (yes: boolean) => { asking?.resolve(yes); setAsking(null) }
  const reopen = () => { setStopped(null); setHeight(heights.get(id) ?? MCP_APP_DEFAULT_HEIGHT) }
  const border = app.prefers_border === true
  const q = asking ? question(asking.request) : null
  return <div testId="mcp-app-card" data-status={stopped ?? (failed ? 'error' : ready ? 'ready' : 'loading')} style={{ display: 'flex', flexDirection: 'column', marginTop: 14, marginBottom: 12 }}>
    <div ref={figure as never} testId="mcp-app-figure" aria-label={`${app.server} app`}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: stopped ? 'auto' : height, overflow: 'hidden', borderRadius: border ? 10 : 4,
        ...(border ? { borderWidth: 1, borderColor: t.border } : {}) }}>
      {stopped ? <StoppedApp server={app.server} reason={stopped} onShow={reopen} /> : <>
        {failed && <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <ProblemState testId="mcp-app-error" title={`Couldn’t open the ${app.server} app`} body="Reload the app to try again." primary={{ label: 'Reload', onClick: () => reloadDoc(id) }} detail={docState(id)?.error} />
        </div>}
        {!ready && !failed && <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
          {LIVE ? <><Spinner size={12} color={t.textTertiary} /><Label color={t.textTertiary} size={12}>Opening app…</Label></>
            : <Label color={t.textSecondary} size={13} style={{ textAlign: 'center', maxWidth: 360 }}>Apps need Kybern’s built-in web view, which isn’t available on this computer.</Label>}
        </div>}
        <div style={{ position: 'absolute', left: 0, top: 0, right: 0, height }}><VisualSlot id={id} height={height} active={inline && shown && !asking} /></div>
      </>}
    </div>
    <div testId="mcp-app-caption" style={{ display: 'flex', alignItems: 'center', gap: 6, height: 24, marginTop: 8, minWidth: 0 }}>
      <Icon source={APP} size={14} color={t.textTertiary} />
      <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{app.server}</Label>
      {connected === false && <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>· View only. Send a message to use the app again.</Label>}
    </div>
    {fullscreen && <McpAppViewer id={id} server={app.server} shown={shown} onSize={setViewer} onClose={() => setDisplayMode('inline')} />}
    {q && asking && <AlertDialog open onOpenChange={open => { if (!open) answer(false) }} testId="mcp-app-ask">
      <AlertDialogHeader>
        <AlertDialogTitle>{q.title}</AlertDialogTitle>
        <AlertDialogDescription>{clip(asking.request.detail)}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="secondary" testId="mcp-app-ask-cancel" onClick={() => answer(false)}>Cancel</AlertDialogClose>
        <AlertDialogClose variant="default" testId="mcp-app-ask-allow" onClick={() => answer(true)}>{q.action}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>}
  </div>
})

/** The app at the window's size: the visuals' full-screen viewer, holding the same live document as the figure. */
function McpAppViewer({ id, server, shown, onSize, onClose }: { id: string; server: string; shown: boolean; onSize: (size: { width: number; height: number }) => void; onClose: () => void }) {
  const renderer = useGpuixRequired(), size = useNativeWindowSize()
  const raw = useDocReady(id)
  const [box, setBox] = useState<PublicInstance | null>(null)
  const [height, setHeight] = useState(400)
  useEffect(() => box ? observeElementBounds(renderer, box.id, e => {
    const r = e.rect
    if (!r) return
    setHeight(h => Math.abs(h - r.height) < 0.5 ? h : r.height)
    onSize({ width: Math.round(r.width), height: Math.round(r.height) })
  }) : undefined, [renderer, box])
  const close = () => { webHost.releaseFocus(); onClose() }
  return <Dialog testId="mcp-app-viewer" width={Math.min(1280, size.width - 64)} radius={16} onClose={close}>
    <div style={{ display: 'flex', flexDirection: 'column', height: Math.max(240, size.height - 64) }}>
      <McpAppViewerHeader id={id} server={server} onClose={close} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, paddingLeft: 24, paddingRight: 24, paddingBottom: 24 }}>
        <div ref={setBox as never} testId="mcp-app-viewer-page" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>
          <VisualSlot id={id} height={height} active={raw.startsWith('modal|') && shown} />
        </div>
      </div>
    </div>
  </Dialog>
}

function McpAppViewerHeader({ id, server, onClose }: { id: string; server: string; onClose: () => void }) {
  const t = useTheme()
  const exit = useDialogClose()
  // A pointer close plays the dialog's exit; the page, which cannot fade with it, leaves first.
  const closeWithExit = () => { webHost.hide(id); if (exit) exit(onClose); else onClose() }
  return <div testId="mcp-app-viewer-header" style={{ display: 'flex', alignItems: 'center', gap: 6, height: 48, flexShrink: 0, paddingLeft: 18, paddingRight: 10 }}>
    <Icon source={APP} size={14} color={t.textTertiary} />
    <Label color={t.text} size={13} lineHeight={18} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{server}</Label>
    <div style={{ flexGrow: 1 }} />
    <Tip label="Exit full screen" shortcut={['esc']} side="bottom" size={24}><IconButton testId="mcp-app-viewer-close" size="sm" icon={T.close} label="Exit full screen" onClick={closeWithExit} /></Tip>
  </div>
}

function StoppedApp({ server, reason, onShow }: { server: string; reason: Exclude<Stopped, null>; onShow: () => void }) {
  const t = useTheme()
  return <div testId="mcp-app-stopped" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingLeft: 12, paddingRight: 6, borderRadius: 10, borderWidth: 1, borderColor: t.border }}>
    <Label color={t.textSecondary} size={13} lineHeight={18} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      {reason === 'navigated' ? `The ${server} app left its page, so Kybern stopped it` : `The ${server} app was closed`}
    </Label>
    <Button size="sm" variant="secondary" testId="mcp-app-show" onClick={onShow}>Show app</Button>
  </div>
}
