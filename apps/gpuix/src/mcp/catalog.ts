// The catalog in Settings → Tools (design `mcp-gateway`, D22): services with an official remote MCP server their own
// company hosts, added with one click. One alphabetical list, no categories.
//
// Each `oauth` entry was checked on its `verified` date: an `initialize` sent without credentials answered 401 with
// `WWW-Authenticate` resource metadata, and the authorization server's metadata names a `registration_endpoint`, so
// Kybern registers itself (dynamic client registration) and the person only signs in. `none` entries answered the
// `initialize` itself: Hugging Face, whose sign-in stays optional in its sheet. GitHub's server registers no clients: it takes a token the person pastes (`token`), kept as a
// secret header. Services that need an OAuth app made by hand are left out (checked 2026-12-10: Asana, Box, HubSpot
// and Render offer no registration; Figma's accepts only clients it approved).
import type { McpServer, McpServerEntry } from '../../../../packages/kybern-client/src/types.ts'

export type CatalogAuth = 'oauth' | 'none' | 'token'

export interface CatalogEntry {
  /** The brand id (`brands.ts`) and the name the server gets in the list. */
  id: string
  name: string
  /** What agents can do with it: verb-first, one line. */
  description: string
  url: string
  docs: string
  auth: CatalogAuth
  /** When `url` last answered as described above (YYYY-MM-DD). */
  verified: string
}

export const CATALOG: readonly CatalogEntry[] = [
  { id: 'atlassian', name: 'Atlassian', description: 'Work with Jira and Confluence', url: 'https://mcp.atlassian.com/v1/mcp', docs: 'https://www.atlassian.com/platform/remote-mcp-server', auth: 'oauth', verified: '2026-12-10' },
  { id: 'buildkite', name: 'Buildkite', description: 'Read pipelines, builds and logs', url: 'https://mcp.buildkite.com/mcp', docs: 'https://buildkite.com/docs/apis/mcp-server', auth: 'oauth', verified: '2026-12-10' },
  { id: 'cloudflare', name: 'Cloudflare', description: 'Manage DNS, Workers, R2 and more', url: 'https://mcp.cloudflare.com/mcp', docs: 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/', auth: 'oauth', verified: '2026-12-10' },
  { id: 'github', name: 'GitHub', description: 'Work with issues and pull requests', url: 'https://api.githubcopilot.com/mcp/', docs: 'https://github.com/github/github-mcp-server', auth: 'token', verified: '2026-12-10' },
  { id: 'huggingface', name: 'Hugging Face', description: 'Search models, datasets and Spaces', url: 'https://huggingface.co/mcp', docs: 'https://huggingface.co/docs/hub/agents-mcp', auth: 'none', verified: '2026-12-10' },
  { id: 'intercom', name: 'Intercom', description: 'Search conversations and contacts', url: 'https://mcp.intercom.com/mcp', docs: 'https://developers.intercom.com/docs/guides/mcp', auth: 'oauth', verified: '2026-12-10' },
  { id: 'linear', name: 'Linear', description: 'Find, create and update issues', url: 'https://mcp.linear.app/mcp', docs: 'https://linear.app/docs/mcp', auth: 'oauth', verified: '2026-12-10' },
  { id: 'neon', name: 'Neon', description: 'Branch and manage Postgres', url: 'https://mcp.neon.tech/mcp', docs: 'https://neon.com/docs/ai/neon-mcp-server', auth: 'oauth', verified: '2026-12-10' },
  { id: 'netlify', name: 'Netlify', description: 'Create, deploy and manage sites', url: 'https://netlify-mcp.netlify.app/mcp', docs: 'https://docs.netlify.com/build/build-with-ai/netlify-mcp-server/', auth: 'oauth', verified: '2026-12-10' },
  { id: 'notion', name: 'Notion', description: 'Search, read and edit pages', url: 'https://mcp.notion.com/mcp', docs: 'https://developers.notion.com/docs/mcp', auth: 'oauth', verified: '2026-12-10' },
  { id: 'paypal', name: 'PayPal', description: 'Manage invoices and payments', url: 'https://mcp.paypal.com/mcp', docs: 'https://developer.paypal.com/tools/mcp-server/', auth: 'oauth', verified: '2026-12-10' },
  { id: 'posthog', name: 'PostHog', description: 'Query analytics and feature flags', url: 'https://mcp.posthog.com/mcp', docs: 'https://posthog.com/docs/model-context-protocol', auth: 'oauth', verified: '2026-12-10' },
  { id: 'prisma', name: 'Prisma', description: 'Manage Prisma Postgres databases', url: 'https://mcp.prisma.io/mcp', docs: 'https://www.prisma.io/docs/postgres/integrations/mcp-server', auth: 'oauth', verified: '2026-12-10' },
  { id: 'railway', name: 'Railway', description: 'Deploy and manage services', url: 'https://mcp.railway.com/', docs: 'https://docs.railway.com/ai/mcp-server', auth: 'oauth', verified: '2026-12-10' },
  { id: 'sentry', name: 'Sentry', description: 'Investigate errors and releases', url: 'https://mcp.sentry.dev/mcp', docs: 'https://docs.sentry.io/product/sentry-mcp/', auth: 'oauth', verified: '2026-12-10' },
  { id: 'stripe', name: 'Stripe', description: 'Work with customers and payments', url: 'https://mcp.stripe.com/', docs: 'https://docs.stripe.com/mcp', auth: 'oauth', verified: '2026-12-10' },
  { id: 'supabase', name: 'Supabase', description: 'Query Postgres and manage projects', url: 'https://mcp.supabase.com/mcp', docs: 'https://supabase.com/docs/guides/getting-started/mcp', auth: 'oauth', verified: '2026-12-10' },
  { id: 'todoist', name: 'Todoist', description: 'Find, add and complete tasks', url: 'https://ai.todoist.net/mcp', docs: 'https://github.com/Doist/todoist-ai', auth: 'oauth', verified: '2026-12-10' },
  { id: 'vercel', name: 'Vercel', description: 'Manage deployments and read logs', url: 'https://mcp.vercel.com/', docs: 'https://vercel.com/docs/mcp/vercel-mcp', auth: 'oauth', verified: '2026-12-10' },
  { id: 'webflow', name: 'Webflow', description: 'Edit sites, pages and CMS content', url: 'https://mcp.webflow.com/mcp', docs: 'https://developers.webflow.com/mcp/reference/overview', auth: 'oauth', verified: '2026-12-10' },
]

/** GitHub's token page, and the one line on what the token needs. */
export const GITHUB_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new'
export const GITHUB_TOKEN_SCOPES = 'Give it access to the repositories agents work in, with read and write for contents, issues and pull requests.'

/** An address as the catalog compares it: scheme and host lowercased, no trailing slash, query or fragment. */
export function sameAddress(left: string, right: string): boolean {
  const normal = (text: string) => {
    try {
      const url = new URL(text.trim())
      return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`.toLowerCase()
    } catch { return text.trim().toLowerCase() }
  }
  return normal(left) === normal(right)
}

/** The entry a listed server came from: its address, or its name when it has none of its own (a stdio server). */
export function catalogEntryOf(server: Pick<McpServerEntry, 'name' | 'server'>): CatalogEntry | null {
  const transport = server.server.transport
  if (transport.type === 'http') return CATALOG.find((entry) => sameAddress(entry.url, transport.url)) ?? null
  return null
}

/** The name a server goes by: a catalog service keeps its proper name while its list name is the catalog's. */
export function shownName(entry: Pick<McpServerEntry, 'name' | 'server'>): string {
  const service = catalogEntryOf(entry)
  return service && entry.name === service.id ? service.name : entry.name
}

/** The catalog without the services already in the list (by address, or by the name they would get). */
export function catalogLeft(servers: readonly Pick<McpServerEntry, 'name' | 'server'>[]): CatalogEntry[] {
  return CATALOG.filter((entry) => !servers.some((server) => server.name === entry.id || catalogEntryOf(server)?.id === entry.id))
}

/** What Add saves for an entry. A `token` entry carries the pasted token as a secret `Authorization` header. */
export function catalogServer(entry: CatalogEntry, token?: string): McpServer {
  const headers = entry.auth === 'token' && token ? [{ name: 'Authorization', value: `Bearer ${token.trim()}`, secret: true }] : []
  return { transport: { type: 'http', url: entry.url, headers } }
}

/** A list name for the entry: its id, or the id with the first free number after it. */
export function catalogName(entry: CatalogEntry, taken: readonly string[]): string {
  if (!taken.includes(entry.id)) return entry.id
  for (let n = 2; ; n++) if (!taken.includes(`${entry.id}-${n}`)) return `${entry.id}-${n}`
}

/** Search: every word typed appears in the name, the description or the address. */
export function matchesSearch(query: string, ...fields: readonly (string | null | undefined)[]): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const text = fields.filter(Boolean).join(' ').toLowerCase()
  return words.every((word) => text.includes(word))
}
