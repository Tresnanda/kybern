// Which mark a server's tile shows, without React: a brand from `brands.ts` when the server is a catalog service or a
// known package (by its address, its package or its name), otherwise the icon the daemon found (`mcp.icon`), otherwise
// the MCP mark. And the colour each mark is drawn in on the tile.
import type { McpTransport } from '../../../../packages/kybern-client/src/types.ts'
import { BRANDS } from './brands.ts'
import { CATALOG, sameAddress } from './catalog.ts'

/** Brand ids the tile can draw (`slack` is the layered mark). */
const KNOWN = new Set([...Object.keys(BRANDS), 'slack'])

/** Addresses whose host doesn't name the brand. */
const HOSTS: Readonly<Record<string, string>> = {
  'api.githubcopilot.com': 'github',
  'netlify-mcp.netlify.app': 'netlify',
  'ai.todoist.net': 'todoist',
}

/** Packages (npm, PyPI) whose name doesn't say whose they are, or says it ambiguously. */
const PACKAGES: Readonly<Record<string, string>> = {
  '@playwright/mcp': '',
  'chrome-devtools-mcp': 'chrome',
  '@modelcontextprotocol/server-postgres': 'postgres',
  '@modelcontextprotocol/server-brave-search': 'brave',
  '@modelcontextprotocol/server-filesystem': '',
  '@modelcontextprotocol/server-memory': '',
  '@modelcontextprotocol/server-everything': '',
  '@modelcontextprotocol/server-sequential-thinking': '',
  'firebase-tools': 'firebase',
  'mongodb-mcp-server': 'mongodb',
  'figma-developer-mcp': 'figma',
}

/** Words in a name, host or package that are a brand's id ("mcp-server-sentry", "mcp.linear.app"). */
function brandIn(text: string): string | null {
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  for (const word of words) {
    const id = word === 'postgresql' ? 'postgres' : word === 'googlechrome' ? 'chrome' : word === 'hf' ? 'huggingface' : word
    if (KNOWN.has(id) && id !== 'mcp' && id !== 'git') return id
  }
  // `git` alone names the Git server (`mcp-server-git`), never `github` or `gitlab` (whole words only above).
  return words.includes('git') ? 'git' : null
}

/** The package a stdio command runs: the first argument that isn't a flag (`npx -y @sentry/mcp-server@latest`), unversioned. */
export function packageOf(transport: Extract<McpTransport, { type: 'stdio' }>): string | null {
  const runner = /(^|[\\/])(npx|bunx|pnpx|uvx|pipx|dlx)(\.exe|\.cmd)?$/i.test(transport.command)
  const args = transport.args ?? []
  const parts = runner ? args : [transport.command, ...args]
  const found = parts.find((part) => part && !part.startsWith('-') && part !== 'dlx' && part !== 'run' && part !== 'exec')
  if (!found) return null
  // `@scope/name@1.2.3` and `name@latest` lose the version; a path keeps its last part.
  const bare = found.replace(/^(@?[^@]+)@.*$/, '$1')
  return /[\\/]/.test(bare) && !bare.startsWith('@') ? bare.split(/[\\/]/).pop() ?? bare : bare
}

/** The brand a server's tile shows, or null for the daemon's icon or the MCP mark. */
export function brandOf(server: { name: string; transport?: McpTransport | null }): string | null {
  const transport = server.transport
  if (transport?.type === 'http') {
    const entry = CATALOG.find((item) => sameAddress(item.url, transport.url))
    if (entry) return entry.id
    try {
      const host = new URL(transport.url).hostname.toLowerCase()
      if (HOSTS[host]) return HOSTS[host]
      const fromHost = brandIn(host.replace(/\.(com|app|dev|io|net|org|ai|co|so|sh|tech)$/, ''))
      if (fromHost) return fromHost
    } catch { /* not an address */ }
  }
  if (transport?.type === 'stdio') {
    const pkg = packageOf(transport)
    if (pkg && pkg in PACKAGES) return PACKAGES[pkg] || null
    const fromPackage = pkg ? brandIn(pkg.replace(/^@modelcontextprotocol\//, '')) : null
    if (fromPackage) return fromPackage
  }
  return brandIn(server.name)
}

// ---- colour ----

/** WCAG relative luminance of `#RRGGBB`, or null for anything else. */
export function relativeLuminance(hex: string): number | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  const value = parseInt(match[1], 16)
  const channel = (shift: number) => {
    const c = ((value >> shift) & 0xff) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
}

/**
 * The colour a single-colour mark is drawn in on the tile: its brand colour, or `text` where that would vanish. On the
 * dark tile that is a near-black brand (luminance under 0.06: Notion, Vercel, GitHub); on the light tile a near-white one
 * (over 0.6: Hugging Face's yellow, Intercom's aqua).
 */
export function markColor(hex: string, appearance: 'light' | 'dark', text: string): string {
  const luminance = relativeLuminance(hex)
  if (luminance === null) return text
  if (appearance === 'dark' ? luminance < 0.06 : luminance > 0.6) return text
  return hex
}

/** A 24 × 24 path as the `<svg source>` GPUIX tints with `color`. */
export function pathSvg(path: string, viewBox = '0 0 24 24'): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><path fill="#000" d="${path}"/></svg>`
}
