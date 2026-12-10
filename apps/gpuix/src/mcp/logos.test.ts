import { describe, expect, test } from 'bun:test'
import { MCP_SERVER_NAME } from '../../../../packages/kybern-client/src/types.ts'
import { BRANDS } from './brands.ts'
import { CATALOG, catalogLeft, catalogName, catalogServer } from './catalog.ts'
import { brandOf, markColor, packageOf } from './logos.ts'

describe('the catalog', () => {
  test('every entry is an https address, dated, alphabetical, with a mark and a valid list name', () => {
    const names = CATALOG.map((entry) => entry.name)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
    expect(new Set(CATALOG.map((entry) => entry.id)).size).toBe(CATALOG.length)
    for (const entry of CATALOG) {
      expect(new URL(entry.url).protocol).toBe('https:')
      expect(new URL(entry.docs).protocol).toBe('https:')
      expect(entry.verified).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(MCP_SERVER_NAME.test(entry.id)).toBe(true)
      expect(BRANDS[entry.id]).toBeDefined()
      // One line in a two-column row at the page's full width.
      expect(entry.description.length).toBeLessThanOrEqual(34)
      expect(entry.description).not.toMatch(/\.$|successfully/i)
    }
  })

  test('a service already in the list, by address or by name, leaves the catalog', () => {
    const linear = { name: 'work-tracker', server: { transport: { type: 'http' as const, url: 'https://MCP.linear.app/mcp/' } } }
    const sentry = { name: 'sentry', server: { transport: { type: 'stdio' as const, command: 'npx', args: ['@sentry/mcp-server'] } } }
    const left = catalogLeft([linear, sentry]).map((entry) => entry.id)
    expect(left).not.toContain('linear')
    expect(left).not.toContain('sentry')
    expect(left).toContain('notion')
  })

  test('the GitHub token goes in a secret header, and a taken name gets a number', () => {
    const github = CATALOG.find((entry) => entry.id === 'github')!
    expect(catalogServer(github, ' ghp_x ')).toEqual({ transport: { type: 'http', url: github.url, headers: [{ name: 'Authorization', value: 'Bearer ghp_x', secret: true }] } })
    expect(catalogName(github, ['github', 'github-2'])).toBe('github-3')
  })
})

describe('marks', () => {
  test('a near-black brand takes the text colour on the dark tile, a near-white one on the light tile', () => {
    expect(markColor(BRANDS.notion.color, 'dark', 'TEXT')).toBe('TEXT')
    expect(markColor(BRANDS.github.color, 'dark', 'TEXT')).toBe('TEXT')
    expect(markColor(BRANDS.vercel.color, 'dark', 'TEXT')).toBe('TEXT')
    expect(markColor(BRANDS.linear.color, 'dark', 'TEXT')).toBe(BRANDS.linear.color)
    expect(markColor(BRANDS.huggingface.color, 'light', 'TEXT')).toBe('TEXT')
    expect(markColor(BRANDS.huggingface.color, 'dark', 'TEXT')).toBe(BRANDS.huggingface.color)
    expect(markColor(BRANDS.notion.color, 'light', 'TEXT')).toBe(BRANDS.notion.color)
  })

  test('known packages, addresses and names find their brand', () => {
    const stdio = (command: string, ...args: string[]) => ({ type: 'stdio' as const, command, args })
    expect(brandOf({ name: 'gh', transport: stdio('npx', '-y', '@modelcontextprotocol/server-github') })).toBe('github')
    expect(brandOf({ name: 'x', transport: stdio('npx', '-y', '@sentry/mcp-server@latest') })).toBe('sentry')
    expect(brandOf({ name: 'db', transport: stdio('npx', '-y', '@supabase/mcp-server-supabase@latest', '--read-only') })).toBe('supabase')
    expect(brandOf({ name: 'n', transport: stdio('npx', '-y', '@notionhq/notion-mcp-server') })).toBe('notion')
    expect(brandOf({ name: 'files', transport: stdio('npx', '-y', '@modelcontextprotocol/server-filesystem', '/tmp') })).toBeNull()
    expect(brandOf({ name: 'browser', transport: stdio('npx', '@playwright/mcp@latest') })).toBeNull()
    expect(brandOf({ name: 'pg', transport: stdio('npx', '-y', '@modelcontextprotocol/server-postgres', 'postgres://x') })).toBe('postgres')
    expect(brandOf({ name: 'repo', transport: stdio('uvx', 'mcp-server-git') })).toBe('git')
    expect(brandOf({ name: 'gh', transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } })).toBe('github')
    expect(brandOf({ name: 'tracker', transport: { type: 'http', url: 'https://mcp.linear.app/sse' } })).toBe('linear')
    expect(brandOf({ name: 'tracker', transport: { type: 'http', url: 'https://mcp.example.com/mcp' } })).toBeNull()
    expect(brandOf({ name: 'stripe' })).toBe('stripe')
    expect(packageOf(stdio('/usr/local/bin/my-server', '--port', '1'))).toBe('my-server')
  })
})
