// A server's tile in Settings → Tools and its sheet: a 40 pt rounded square a step darker than the page in dark mode and a
// white one in light mode, with a hairline edge, holding the server's mark at half its size. The mark is the brand's
// (`brands.ts`, in its colour unless that would vanish on the tile), else the icon the daemon found for a listed HTTP
// server, else, as T3 Code does, a terminal for a command (stdio) server or a globe for an HTTP one in secondary ink (the MCP
// mark only when the transport isn't known). An icon the daemon finds later replaces the globe in place.
import type { McpTransport } from '../../../../packages/kybern-client/src/types.ts'
import { ICONS } from '../icons.tsx'
import { S } from '../settings/glyphs.ts'
import { ink, useTheme } from '../ui.tsx'
import { BRANDS, SLACK } from './brands.ts'
import { brandOf, markColor, pathSvg } from './logos.ts'
import { useServerIcon } from './serverIcon.ts'

export function ServerTile({ name, transport, brand, listed = false, signedIn = false, size = 40, testId }: {
  name: string
  transport?: McpTransport | null
  /** A brand id to draw instead of looking one up (a catalog entry). */
  brand?: string | null
  /** In this machine's list: the daemon can be asked for its own icon. */
  listed?: boolean
  signedIn?: boolean
  size?: number
  testId?: string
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const id = brand !== undefined ? brand : brandOf({ name, transport })
  const address = transport?.type === 'http' ? transport.url : null
  const icon = useServerIcon(name, address, signedIn, dark ? 'dark' : 'light', listed && !id)
  // A fetched icon drawn in near-black ink on the dark tile (or near-white on the light one) gets the other tile.
  const flip = !!icon && (dark ? icon.ink === 'dark' : icon.ink === 'light')
  const onDark = dark !== flip
  const glyph = Math.round(size * 0.5)
  const style = { width: glyph, height: glyph, flexShrink: 0, pointerEvents: 'none' as const }
  const mark = id ? BRANDS[id] : undefined
  const text = onDark ? 'rgba(250, 250, 250, 0.94)' : 'rgba(13, 13, 13, 0.9)'
  return <div testId={testId} aria-hidden style={{
    width: size,
    height: size,
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: Math.round(size * 0.25),
    borderWidth: 1,
    borderColor: onDark ? 'rgba(255, 255, 255, 0.07)' : ink(t, dark ? 0.1 : 0.08),
    backgroundColor: onDark ? (dark ? 'rgba(0, 0, 0, 0.32)' : '#1c1c1e') : '#ffffff',
    ...(onDark ? {} : { boxShadow: { offsetX: 0, offsetY: 1, blurRadius: 2, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.05)' } }),
    pointerEvents: 'none',
  }}>
    {id === 'slack'
      ? <div style={{ position: 'relative', ...style }}>{SLACK.layers.map((layer, i) => <svg key={i} source={pathSvg(layer.path, SLACK.viewBox)} style={{ position: 'absolute', left: 0, top: 0, ...style, color: layer.color }} />)}</div>
      : mark ? <svg source={pathSvg(mark.path)} style={{ ...style, color: markColor(mark.color, onDark ? 'dark' : 'light', text) }} />
        : icon ? <img src={icon.file} objectFit="contain" style={{ ...style, borderRadius: 3 }} />
          : transport ? <svg source={transport.type === 'stdio' ? S.terminal : ICONS.globe} style={{ ...style, color: t.textSecondary }} />
            : <svg source={S.mcp} style={{ ...style, width: glyph - 2, height: glyph - 2, color: t.textSecondary }} />}
  </div>
}
