// A server the thread's sessions reach through the MCP gateway needs a sign-in (`mcp_sign_in_requested`). While it waits it is a card
// under the turn, built like the pull request card (`PrCard.tsx`: the raised rim, the band, a 28 tile): the server's tile as
// Settings → Tools draws it (the brand's mark, else a globe), "Sign in to Sentry to use its tools" (a catalog service by its
// proper name), Sign in and an icon-only Dismiss. While the browser is open the card holds the sign-in's own controls
// (`mcp/SignInPanel.tsx`). Signed in, or dismissed, it settles to one quiet line.
import { useEffect, useState } from 'react'
import type { McpSignInRequest, McpSignInResolution, ThreadId } from '../../../../packages/kybern-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { shownName } from '../mcp/catalog.ts'
import { ServerTile } from '../mcp/ServerTile.tsx'
import { SignInPanel } from '../mcp/SignInPanel.tsx'
import { forgetSignIn, signInTo, usePendingSignIn } from '../mcp/signIn.ts'
import { N } from '../nav/glyphs.ts'
import { raisedRim, useGlass } from '../platform/glass.ts'
import { problemSentence } from '../problems/sentence.ts'
import { callThread, machineOfThreadId } from '../state.ts'
import { over } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'
import { alpha, fg, muted, RowIcon, ROW_LINE, TEXT } from './kit.tsx'

const RADIUS = 10.4

export function McpSignInRow({ threadId, request, resolution }: { threadId: ThreadId; request: McpSignInRequest; resolution: McpSignInResolution | null }) {
  const t = useTheme()
  const g = useGlass()
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState('')
  // The list that holds the server: the machine the request names, else the thread's own.
  const holder = request.machine_id ?? machineOfThreadId(threadId)
  const sign = usePendingSignIn(request.server, holder)
  useEffect(() => { if (resolution) forgetSignIn(request.server, holder) }, [resolution, request.server, holder])
  const dismiss = async () => {
    if (dismissing) return
    setDismissing(true); setError('')
    try { await callThread(threadId, 'mcp.signin.dismiss', { thread_id: threadId, request_id: request.id }) }
    catch (e) { setError(problemSentence(e, { action: 'dismiss the sign-in' })) }
    finally { setDismissing(false) }
  }
  const on = request.machine_name ? ` on ${request.machine_name}` : ''
  // A card shown before the request carried the address has only the name: it draws the MCP mark.
  const transport = request.url ? { type: 'http' as const, url: request.url } : null
  const name = transport ? shownName({ name: request.server, server: { transport } }) : request.server

  if (resolution) {
    const line = resolution === 'signed_in' ? `Signed in to ${name}${on}` : `Dismissed the sign-in to ${name}${on}`
    return <div testId={`mcp-sign-in-row:${request.id}`} role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, height: ROW_LINE, marginTop: 6, marginBottom: 6, minWidth: 0 }}>
      <RowIcon source={resolution === 'signed_in' ? T.check : N.x} color={muted(t)} />
      <Label color={muted(t)} lineHeight={ROW_LINE} truncate style={{ flexShrink: 1, minWidth: 0 }}>{line}</Label>
    </div>
  }

  const border = t.variant === 'dark' ? alpha(t.borderLight, 0.55) : t.borderLight
  return (
    <div testId={`mcp-sign-in-row:${request.id}`} role="status" style={{ position: 'relative', display: 'flex', flexDirection: 'column', marginTop: 8, marginBottom: 12, borderRadius: RADIUS, overflow: 'hidden', borderWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? g.raised : undefined }}>
      <GlassEdge radius={RADIUS} color={g.highlight} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 10, paddingRight: 8, paddingTop: 9, paddingBottom: 9, backgroundColor: g.on ? g.band : over(alpha(t.codeSurface, 0.4), t.surface) }}>
        <ServerTile name={request.server} transport={transport} size={28} />
        <Label color={fg(t, 0.94)} lineHeight={TEXT.lineHeight} weight={500} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{`Sign in to ${name}${on} to use its tools`}</Label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {!sign && <Button testId="mcp-sign-in-row-sign-in" variant="primary" size="sm" onClick={() => void signInTo(request.server, holder)}>Sign in</Button>}
          <IconButton testId="mcp-sign-in-row-dismiss" icon={N.x} label="Dismiss" size="sm" disabled={dismissing} onClick={() => void dismiss()} />
        </div>
      </div>
      {(sign || error) && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 48, paddingRight: 10, paddingTop: 8, paddingBottom: 10, borderTopWidth: 1, borderColor: raisedRim(g, border) }}>
        {sign && <SignInPanel sign={sign} machineId={holder} status testId="mcp-sign-in-row-panel" />}
        {error && <Label color={t.warning} size={12} lineHeight={17}>{error}</Label>}
      </div>}
    </div>
  )
}
