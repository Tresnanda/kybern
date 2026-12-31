import { describe, expect, test } from 'bun:test'
import { joinCommand, splitCommand } from '../shared/commandLine.ts'
import { serverFromDraft } from './model.ts'
import { fillBlanks, freeName, readPasted, valueLabel } from './paste.ts'

const one = (text: string, taken: string[] = []) => {
  const { servers, problem } = readPasted(text, taken)
  expect(problem).toBeUndefined(); expect(servers).toHaveLength(1)
  const { draft, blanks } = servers[0]!
  return { name: draft.name, transport: serverFromDraft(draft).transport as any, needs: [...draft.env, ...draft.headers].filter((row) => row.required).map((row) => row.name), blanks }
}

describe('a pasted server', () => {
  test('a link is a server at that address, named for the service', () => {
    expect(one('https://mcp.linear.app/mcp')).toMatchObject({ name: 'linear', transport: { type: 'http', url: 'https://mcp.linear.app/mcp' } })
    expect(one('https://api.githubcopilot.com/mcp/').name).toBe('github')
    expect(one('https://mcp.acme.dev/v1').name).toBe('acme')
    expect(one('http://localhost:3845/mcp').name).toBe('local-3845')
  })
  test('a command keeps its arguments, and npx never waits for an answer', () => {
    expect(one('npx @playwright/mcp@latest')).toMatchObject({ name: 'playwright', transport: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] } })
    expect(one('$ uvx mcp-server-fetch')).toMatchObject({ name: 'fetch', transport: { command: 'uvx', args: ['mcp-server-fetch'] } })
    expect(one('docker run -i --rm -e GITHUB_TOKEN ghcr.io/github/github-mcp-server').name).toBe('github')
    expect(one('node /Users/ana/code/weather/build/index.js').name).toBe('weather')
    expect(one('uv --directory /srv/notes run server.py').name).toBe('notes')
    expect(one('"C:\\Program Files\\Tool\\tool.exe" serve')).toMatchObject({ name: 'tool', transport: { command: 'C:\\Program Files\\Tool\\tool.exe', args: ['serve'] } })
  })
  test('a package name, its npm page and its install line run with npx', () => {
    for (const text of ['@upstash/context7-mcp', 'https://www.npmjs.com/package/@upstash/context7-mcp', 'npm install -g @upstash/context7-mcp'])
      expect(one(text)).toMatchObject({ name: 'context7', transport: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } })
  })
  test('another agent’s add command is read as the server inside it', () => {
    expect(one('claude mcp add --transport http sentry https://mcp.sentry.dev/mcp')).toMatchObject({ name: 'sentry', transport: { type: 'http', url: 'https://mcp.sentry.dev/mcp' } })
    expect(one('claude mcp add airtable -s user --env AIRTABLE_API_KEY=YOUR_KEY -- npx -y airtable-mcp-server')).toMatchObject({ name: 'airtable', transport: { command: 'npx', args: ['-y', 'airtable-mcp-server'] }, needs: ['AIRTABLE_API_KEY'] })
    expect(one('codex mcp add docs --url https://docs.example.com/mcp').transport.url).toBe('https://docs.example.com/mcp')
    expect(one(`claude mcp add-json weather '{"type":"stdio","command":"weather","args":["--now"]}'`)).toMatchObject({ name: 'weather', transport: { command: 'weather', args: ['--now'] } })
    expect(one('claude mcp add --transport http api https://api.example.com/mcp \\\n  --header "Authorization: Bearer your-token"')).toMatchObject({ needs: ['Authorization'] })
  })
  test('the JSON of a guide, whole or in part', () => {
    const inner = `"github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<YOUR_TOKEN>", "LOG": "info" }, }`
    for (const text of [`{ "mcpServers": { ${inner} } }`, `{ ${inner} }`, inner, '```json\n{ "mcpServers": { // yours\n' + inner + ' } }\n```']) {
      const server = one(text)
      expect(server).toMatchObject({ name: 'github', needs: ['GITHUB_PERSONAL_ACCESS_TOKEN'] })
      expect(server.transport.env).toContainEqual({ name: 'LOG', value: 'info' })
    }
    expect(one('{"mcp":{"x":{"type":"local","command":["bun","x","my-tool"],"environment":{"A":"1"}}}}').transport).toMatchObject({ command: 'bun', args: ['x', 'my-tool'] })
    expect(readPasted('{"mcpServers":{"a":{"url":"https://a.dev/mcp"},"b":{"command":"b"}}}').servers.map((s) => s.draft.name)).toEqual(['a', 'b'])
  })
  test('Codex’s TOML', () => {
    expect(one('[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "@upstash/context7-mcp"]')).toMatchObject({ name: 'context7', transport: { command: 'npx' } })
  })
  test('a bridge to an address is that address: Kybern signs in itself', () => {
    expect(one('npx -y mcp-remote https://mcp.acme.dev/sse2')).toMatchObject({ name: 'acme', transport: { type: 'http', url: 'https://mcp.acme.dev/sse2' } })
  })
  test('a real secret stays, hidden; a stand-in is asked for', () => {
    const kept = readPasted('API_KEY=sk-live-123 npx thing-mcp').servers[0]!.draft.env[0]!
    expect(kept).toMatchObject({ name: 'API_KEY', value: 'sk-live-123', secret: true, required: false })
    const args = readPasted('npx figma-mcp --figma-api-key=YOUR-KEY --stdio').servers[0]!
    expect(args.blanks).toEqual([{ text: 'YOUR-KEY', label: 'Key', kind: 'secret' }])
    expect(fillBlanks(args, { 'YOUR-KEY': 'abc' }).args).toBe('-y\nfigma-mcp\n--figma-api-key=abc\n--stdio')
    const folder = readPasted('npx -y @modelcontextprotocol/server-filesystem /Users/username/Desktop /path/to/other').servers[0]!
    expect(folder.blanks.map((blank) => [blank.label, blank.kind])).toEqual([['Folder', 'folder'], ['Another folder', 'folder']])
    expect(folder.draft.name).toBe('filesystem')
  })
  test('a pasted token gets its scheme back', () => {
    const { draft } = readPasted('claude mcp add --transport http api https://api.example.com/mcp --header "Authorization: Bearer <token>"').servers[0]!
    const filled = { ...draft, headers: draft.headers.map((row) => ({ ...row, value: 'abc' })) }
    expect((serverFromDraft(filled).transport as any).headers).toEqual([{ name: 'Authorization', value: 'Bearer abc', secret: true }])
  })
  test('what can’t be read says what to paste', () => {
    expect(readPasted('')).toEqual({ servers: [] })
    expect(readPasted('https://github.com/acme/weather-mcp').problem).toContain('setup guide')
    expect(readPasted('please add the weather one!').problem).toContain('Paste')
    expect(readPasted('{ "mcpServers": ').problem).toContain('Paste')
  })
  test('names are free and allowed', () => {
    expect(one('npx @playwright/mcp', ['playwright']).name).toBe('playwright-2')
    expect(freeName('Kybern Tools', [])).toBe('my-kybern-tools')
    expect(freeName('3d', [])).toBe('my-3d')
  })
  test('a value is asked for in words', () => {
    expect(valueLabel('GITHUB_PERSONAL_ACCESS_TOKEN')).toBe('GitHub personal access token')
    expect(valueLabel('YOUR_API_KEY')).toBe('API key')
    expect(valueLabel('<your-database-url>')).toBe('Database URL')
  })
})

test('a command line splits and joins back', () => {
  for (const words of [['npx', '-y', 'a b', "it's", '', 'C:\\x\\y'], ['a', '--json={"k":"v"}', '$HOME']]) expect(splitCommand(joinCommand(words))).toEqual(words)
  expect(splitCommand(`a "b \\"c\\"" 'd e' f\\ g`)).toEqual(['a', 'b "c"', 'd e', 'f g'])
})
