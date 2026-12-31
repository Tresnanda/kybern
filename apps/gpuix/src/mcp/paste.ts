// "Add a server" reads what people have: a link, a command from a setup guide (`npx …`, `claude mcp add …`), or the JSON or TOML a
// guide says to paste into an agent's config. It becomes the server, a name, and the few values only the person knows. Pure.
import type { McpTransport, McpVariable } from '../../../../packages/kybern-client/src/types.ts'
import { MCP_SERVER_NAME } from '../../../../packages/kybern-client/src/types.ts'
import { splitCommand } from '../shared/commandLine.ts'
import { CATALOG, sameAddress } from './catalog.ts'
import { emptyDraft, variableDraft, type ServerDraft } from './model.ts'

/** A stand-in in the address or arguments (`YOUR_API_KEY`, `/path/to/folder`) that the person replaces. */
export interface Blank { text: string; label: string; kind: 'secret' | 'folder' | 'text' }
export interface PastedServer { draft: ServerDraft; blanks: Blank[] }
export interface Pasted { servers: PastedServer[]; /** Why nothing can be read from it, with what to paste instead. */ problem?: string }

const SECRET = /(key|token|secret|password|passwd|credentials?|authorization|bearer|pat)$/i
const isSecret = (name: string) => SECRET.test(name.replace(/[^a-z0-9]+$/i, ''))
/** What guides write where a value goes: `<token>`, `YOUR_API_KEY`, `your-key-here`, `xxxx`, `${input:token}`, `...`. */
const STAND_IN = /<[^<>\s][^<>]*>|\$\{input:[^}]+\}|\b(?:YOUR|MY|INSERT|REPLACE|ENTER)[_-][A-Z0-9_-]+\b|\b(?:your|insert|replace)[-_ ][a-z0-9_-]*(?:key|token|secret|password|id|url|here|name|org)[a-z0-9_-]*\b|\b[xX]{4,}\b/
const FOLDER = /^(?:\/path\/to\/.+|\/(?:Users|home)\/(?:username|user|you|me|yourname|your-name)\b.*|[A-Z]:\\(?:Users\\(?:username|user|you)|path\\to)\b.*)$/i
const empty = (value: string) => !value.trim() || /^\.{3,}$|^…$/.test(value.trim())

const UPPER = new Set(['api', 'url', 'id', 'pat', 'ssh', 'aws', 'uri', 'db', 'sql', 'dsn', 'oauth', 'mcp', 'jwt'])
const KNOWN: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', openai: 'OpenAI', postgres: 'Postgres', posthog: 'PostHog', figma: 'Figma' }
/** `GITHUB_PERSONAL_ACCESS_TOKEN` → "GitHub personal access token". */
export function valueLabel(name: string): string {
  const words = name.replace(/^\$\{input:|[<>{}$]/g, '').replace(/^(?:your|my|insert|replace|enter)[-_ ]+/i, '').replace(/[-_ ]*here$/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((word) => word.toLowerCase())
  if (!words.length || words.every((word) => /^x+$/.test(word))) return 'Value'
  return words.map((word, i) => KNOWN[word] ?? (UPPER.has(word) ? (word === 'oauth' ? 'OAuth' : word.toUpperCase()) : i ? word : word[0]!.toUpperCase() + word.slice(1))).join(' ')
}

// ---- names ----

const NOISE = /^(?:mcp|server|mcpserver|remote|api|sdk|cli|app|www|the)$/
const tidy = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word && !NOISE.test(word)).join('-')
/** A short name for a package, image or file: `@playwright/mcp@latest` → `playwright`, `mcp-server-fetch` → `fetch`. */
function packageName(spec: string): string {
  const plain = spec.replace(/^(?:npm|git\+https?|https?):(?:\/\/)?/, '').replace(/(?<=.)@[^/@]*$/, '').replace(/:[\w.-]+$/, '').replace(/\[[^\]]*\]|==.*$/g, '')
  const parts = plain.split(/[\\/]/).filter(Boolean)
  const base = tidy(parts.at(-1)?.replace(/\.(?:[cm]?[jt]s|py|rb|sh|exe|jar|git)$/i, '') ?? '')
  if (base && !/^(?:index|main|dist|build|src|run|start)$/.test(base)) return base
  for (const part of parts.slice(0, -1).reverse()) { const name = tidy(part); if (name && !/^(?:dist|build|src|bin|out|lib|modelcontextprotocol)$/.test(name)) return name }
  return ''
}
const RUNNERS = /^(?:npx|bunx|uvx|pnpx|pipx|npm|pnpm|yarn|bun|uv|node|deno|python3?|py|tsx|docker|podman|cmd|sh|bash|go|cargo|java|dnx)(?:\.(?:cmd|exe))?$/i
const VALUED = /^(?:-e|--env|-v|--volume|--mount|--name|-p|--publish|--network|--env-file|-w|--workdir|--directory|--from|--package|--entrypoint|-jar|--with|--project)$/
function commandName(command: string, args: readonly string[]): string {
  const program = command.split(/[\\/]/).at(-1) ?? command
  if (!RUNNERS.test(program)) return packageName(program)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (/^--(?:from|directory|project|package)$/.test(arg) && args[i + 1]) { const name = packageName(args[i + 1]!); if (name) return name }
    if (arg === '--name' && args[i + 1]) return tidy(args[i + 1]!)
    if (VALUED.test(arg)) { i++; continue }
    if (arg.startsWith('-') || arg === '/c' || RUNNERS.test(arg) || /^(?:run|exec|x|dlx|tool|start|create|mod)$/.test(arg)) continue
    const name = packageName(arg)
    if (name) return name
  }
  return ''
}
function addressName(address: string): string {
  const service = CATALOG.find((entry) => sameAddress(entry.url, address))
  if (service) return service.id
  try {
    const { hostname, port } = new URL(address)
    if (/^(?:localhost|127\.|0\.0\.0\.0|\[)/.test(hostname)) return port ? `local-${port}` : 'local'
    const labels = hostname.split('.')
    return tidy(labels.length > 2 ? labels.slice(0, -1).filter((label) => !/^(?:co|com|net|org|vercel|netlify|workers|fly|run)$/.test(label)).at(-1) ?? labels[0]! : labels[0]!)
  } catch { return '' }
}
/** A name the daemon takes, that no other server has. */
export function freeName(wanted: string, taken: readonly string[]): string {
  const name = tidy(wanted) || wanted.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+|-+$/g, '') || 'server'
  const base = (/^[a-z]/.test(name) && !name.startsWith('kybern') ? name : `my-${name}`).slice(0, 44).replace(/-+$/, '')
  if (!taken.includes(base)) return base
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`
}

// ---- the pieces ----

type Spec = { name?: string; transport: McpTransport; oauth?: { clientId: string; clientSecret?: string } }
const variables = (record: unknown): McpVariable[] => record && typeof record === 'object' && !Array.isArray(record)
  ? Object.entries(record as Record<string, unknown>).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)).map(([name, value]) => ({ name, value: String(value) })) : []
const words = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => ['string', 'number', 'boolean'].includes(typeof item)).map(String) : [])

/** A package runner that asks before it downloads would wait forever: answer it. A `mcp-remote` bridge is its address: Kybern signs in itself. */
function stdio(command: string, args: string[], env: McpVariable[], cwd?: string): McpTransport {
  if (/^cmd(?:\.exe)?$/i.test(command) && args[0]?.toLowerCase() === '/c' && args[1]) return stdio(args[1], args.slice(2), env, cwd)
  const bridge = args.findIndex((arg) => /^mcp-remote(?:@.*)?$/.test(arg))
  const address = bridge >= 0 ? args.slice(bridge + 1).find((arg) => /^https?:\/\//.test(arg)) : undefined
  if (address) {
    const headers = args.flatMap((arg, i) => (arg === '--header' && args[i + 1] ? [header(args[i + 1]!)] : []))
      .map((item) => ({ ...item, value: item.value.replace(/\$\{(\w+)\}/g, (whole, name: string) => env.find((v) => v.name === name)?.value ?? whole) }))
    return { type: 'http', url: address, headers }
  }
  if (/^npx(?:\.cmd)?$/i.test(command) && !args.some((arg) => arg === '-y' || arg === '--yes')) args = ['-y', ...args]
  return { type: 'stdio', command, args, ...(cwd ? { cwd } : {}), env }
}
const header = (text: string): McpVariable => { const at = text.search(/[:=]/); return at < 0 ? { name: text.trim(), value: '' } : { name: text.slice(0, at).trim(), value: text.slice(at + 1).trim() } }
const assignment = (text: string): McpVariable | null => { const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(text); return match ? { name: match[1]!, value: match[2]! } : null }

function fromEntry(name: string | undefined, entry: Record<string, unknown>): Spec | null {
  const address = [entry.url, entry.serverUrl, entry.httpUrl, entry.uri].find((value): value is string => typeof value === 'string')
  if (address) {
    const bearer = typeof entry.bearer_token_env_var === 'string' ? [{ name: 'Authorization', value: `Bearer \${${entry.bearer_token_env_var}}` }] : []
    const oauth = (entry.auth ?? entry.oauth) as Record<string, unknown> | undefined
    const clientId = oauth && typeof oauth === 'object' ? oauth.clientId ?? oauth.client_id ?? oauth.CLIENT_ID : undefined
    return { name, transport: { type: 'http', url: address, headers: [...variables(entry.headers ?? entry.http_headers), ...bearer] }, ...(typeof clientId === 'string' ? { oauth: { clientId } } : {}) }
  }
  const line = Array.isArray(entry.command) ? words(entry.command) : typeof entry.command === 'string' ? (entry.args || !/\s/.test(entry.command.trim()) ? [entry.command.trim()] : splitCommand(entry.command)) : []
  if (!line.length) return null
  return { name, transport: stdio(line[0]!, [...line.slice(1), ...words(entry.args)], variables(entry.env ?? entry.environment), typeof entry.cwd === 'string' ? entry.cwd : undefined) }
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function fromConfig(value: unknown): Spec[] {
  if (Array.isArray(value)) return value.flatMap(fromConfig)
  if (!record(value)) return []
  for (const key of ['mcpServers', 'mcp_servers', 'context_servers', 'servers', 'mcp']) if (record(value[key])) return fromConfig(value[key])
  const own = fromEntry(typeof value.name === 'string' ? value.name : undefined, value)
  if (own) return [own]
  return Object.entries(value).flatMap(([name, entry]) => { const spec = record(entry) ? fromEntry(name, entry) : null; return spec ? [spec] : [] })
}
/** JSON as guides print it: comments, trailing commas, and a piece without its outer braces. */
function parseJson(text: string): unknown {
  const clean = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string: string | undefined) => string ?? '').replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string: string | undefined) => string ?? '').trim().replace(/,$/, '')
  for (const attempt of [clean, `{${clean}}`]) { try { return JSON.parse(attempt) } catch { /* the next reading */ } }
  return undefined
}

/** `claude mcp add …`, `codex mcp add …`, `gemini mcp add …`: the server inside another agent's command. */
function fromAgentCommand(line: string[]): Spec | null {
  const at = line.findIndex((word, i) => word === 'mcp' && /^add(?:-json)?$/.test(line[i + 1] ?? ''))
  if (at < 0) return null
  let rest = line.slice(at + 2)
  if (line[at + 1] === 'add-json') {
    const plain = rest.filter((word, i) => !word.startsWith('-') && !/^(?:-s|--scope)$/.test(rest[i - 1] ?? ''))
    const entry = parseJson(plain[1] ?? '')
    return record(entry) ? fromEntry(plain[0], entry) : null
  }
  const dash = rest.indexOf('--')
  const tail = dash >= 0 ? rest.slice(dash + 1) : []
  if (dash >= 0) rest = rest.slice(0, dash)
  const env: McpVariable[] = [], headers: McpVariable[] = [], plain: string[] = []
  let url = '', clientId = ''
  for (let i = 0; i < rest.length; i++) {
    const [flag, inline] = /^--[^=]+=/.test(rest[i]!) ? [rest[i]!.slice(0, rest[i]!.indexOf('=')), rest[i]!.slice(rest[i]!.indexOf('=') + 1)] : [rest[i]!, undefined]
    const next = () => inline ?? rest[++i] ?? ''
    // Once the command starts, its flags are its own.
    if (plain.length >= 2 && !/^https?:/.test(plain[1]!)) { plain.push(rest[i]!); continue }
    if (/^(?:-e|--env)$/.test(flag)) { do { const item = assignment(next()); if (item) env.push(item) } while (inline === undefined && assignment(rest[i + 1] ?? '')) }
    else if (/^(?:-H|--header)$/.test(flag)) headers.push(header(next()))
    else if (flag === '--url') url = next()
    else if (flag === '--client-id') clientId = next()
    else if (flag === '--bearer-token-env-var') headers.push({ name: 'Authorization', value: `Bearer \${${next()}}` })
    else if (/^(?:-s|--scope|-t|--transport|--type|--callback-port|--timeout)$/.test(flag)) next()
    else if (!flag.startsWith('-')) plain.push(flag)
  }
  const [name, ...own] = plain
  const command = tail.length ? tail : own
  const address = url || (/^https?:\/\//.test(command[0] ?? '') ? command[0]! : '')
  if (address) return { name, transport: { type: 'http', url: address, headers }, ...(clientId ? { oauth: { clientId } } : {}) }
  return command.length ? { name, transport: stdio(command[0]!, command.slice(1), env) } : null
}

function fromCommand(text: string): Spec | null {
  const env: McpVariable[] = []
  // `export KEY=…` lines set the values of the command after them; comments and prompts are not part of it.
  const lines = text.replace(/[ \t]*[\\`^]\r?\n[ \t]*/g, ' ').split('\n').map((line) => line.replace(/^\s*(?:[$>%]\s+)?/, '').trim()).filter((line) => line && !line.startsWith('#'))
  let line: string[] = []
  for (const each of lines) {
    const exported = /^(?:export|set)\s+(.+)$/.exec(each)
    const item = exported && assignment(splitCommand(exported[1]!)[0] ?? '')
    if (item) env.push(item)
    else if (!line.length) line = splitCommand(each)
  }
  const agent = fromAgentCommand(line)
  if (agent) return agent
  const added = line.indexOf('--add-mcp')
  if (added >= 0) return fromConfig(parseJson(line[added + 1] ?? ''))[0] ?? null
  if (line[0] === 'env') line = line.slice(1)
  for (let item = assignment(line[0] ?? ''); item; item = assignment(line[0] ?? '')) { env.push(item); line = line.slice(1) }
  if (!line.length) return null
  // `npm install -g x` installs what `npx x` runs.
  if (/^(?:npm|pnpm|yarn|bun)$/.test(line[0]!) && /^(?:i|install|add)$/.test(line[1] ?? '') || line[0] === 'yarn' && line[1] === 'global') {
    const wanted = line.slice(2).find((word) => !word.startsWith('-') && word !== 'add')
    return wanted ? { transport: stdio('npx', [wanted], env) } : null
  }
  // Words without a flag, a path or a package in them are a sentence, not a command.
  if (line.length > 2 && !RUNNERS.test(line[0]!) && !line.some((word) => /[-/\\.@=\d]/.test(word.slice(0, -1)))) return null
  if (line.length === 1) {
    if (/^@[\w.-]+\/[\w.-]+(?:@[\w.-]+)?$/.test(line[0]!) || /^[a-z0-9][\w.-]*(?:-mcp|mcp-)[\w.-]*(?:@[\w.-]+)?$/.test(line[0]!)) return { transport: stdio('npx', line, env) }
    if (!/[\\/]/.test(line[0]!) && !/^[\w.-]+$/.test(line[0]!)) return null
  }
  return /^[\w@.~\\/:$%{} -]+$/.test(line[0]!) ? { transport: stdio(line[0]!, line.slice(1), env) } : null
}

function fromLink(address: string): Spec | { problem: string } {
  const url = new URL(address)
  const wanted = /(?:^|\.)npmjs\.com$/.test(url.hostname) ? /^\/package\/((?:@[^/]+\/)?[^/]+)/.exec(url.pathname)?.[1] : undefined
  if (wanted) return { transport: stdio('npx', [decodeURIComponent(wanted)], []) }
  if (/^(?:www\.)?(?:github|gitlab)\.com$|(?:^|\.)npmjs\.com$|^pypi\.org$/.test(url.hostname)) return { problem: 'That is the project’s page. Copy the command or JSON from its setup guide and paste it here.' }
  return { transport: { type: 'http', url: address, headers: [] } }
}

// ---- the whole ----

function toServer(spec: Spec, taken: readonly string[]): PastedServer {
  const service = spec.transport.type === 'http' ? CATALOG.find((entry) => sameAddress(entry.url, (spec.transport as { url: string }).url)) : undefined
  const transport: McpTransport = service?.auth === 'token' && spec.transport.type === 'http' && !spec.transport.headers?.length
    ? { ...spec.transport, headers: [{ name: 'Authorization', value: 'Bearer <token>' }] } : spec.transport
  const guess = transport.type === 'http' ? addressName(transport.url) : commandName(transport.command, transport.args ?? [])
  const name = spec.name && MCP_SERVER_NAME.test(spec.name) && !spec.name.startsWith('kybern') && !taken.includes(spec.name) ? spec.name : freeName(spec.name || guess, taken)
  const row = ({ name: key, value }: McpVariable, inHeader = false) => {
    const missing = empty(value) || STAND_IN.test(value)
    // `Bearer <token>`: the person pastes the token, never the word before it.
    const scheme = inHeader && missing ? /^(Bearer|Basic|Token)\s/i.exec(value)?.[1] : undefined
    return { ...variableDraft({ name: key, value: missing ? '' : value, secret: !/^\$\{\w+(?::-[^}]*)?\}$/.test(value) && (inHeader ? isSecret(key) || missing : isSecret(key)), required: missing }), ...(scheme ? { prefix: `${scheme} ` } : {}) }
  }
  const draft: ServerDraft = transport.type === 'http'
    ? { ...emptyDraft(), name, kind: 'http', url: transport.url, headers: (transport.headers ?? []).map((item) => row(item, true)), ...(spec.oauth ? { oauth: true, clientId: spec.oauth.clientId } : {}) }
    : { ...emptyDraft(), name, kind: 'stdio', command: transport.command, args: (transport.args ?? []).join('\n'), cwd: transport.cwd ?? '', env: (transport.env ?? []).map((item) => row(item)) }
  const blanks: Blank[] = []
  const blank = (text: string, before = '') => {
    if (blanks.some((item) => item.text === text)) return
    if (FOLDER.test(text)) { blanks.push({ text, label: blanks.some((item) => item.kind === 'folder') ? 'Another folder' : 'Folder', kind: 'folder' }); return }
    const label = valueLabel(text) === 'Value' && before ? valueLabel(before) : valueLabel(text)
    blanks.push({ text, label, kind: isSecret(label.replaceAll(' ', '_')) || isSecret(before) ? 'secret' : 'text' })
  }
  const parts = transport.type === 'http' ? [transport.url] : transport.args ?? []
  parts.forEach((part, i) => {
    if (FOLDER.test(part)) { blank(part); return }
    const found = new RegExp(STAND_IN.source, 'g')
    for (const match of part.matchAll(found)) blank(match[0], /([\w-]+)=$/.exec(part.slice(0, match.index))?.[1] ?? (/^--?/.test(parts[i - 1] ?? '') ? parts[i - 1]! : ''))
  })
  return { draft, blanks }
}

/** What was pasted, as servers ready to add. Nothing yet, or nothing readable, gives no server. */
export function readPasted(input: string, taken: readonly string[] = []): Pasted {
  const text = input.trim().replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, '$1').replace(/^`([^`]*)`$/, '$1').trim()
  if (!text) return { servers: [] }
  let specs: Spec[] = []
  if (/^https?:\/\/\S+$/i.test(text)) {
    try { const spec = fromLink(text); if ('problem' in spec) return { servers: [], problem: spec.problem }; specs = [spec] } catch { return { servers: [], problem: 'That link isn’t complete. Paste it again.' } }
  } else if (/^\[[\w."-]+\]\s*$/m.test(text) && /^\s*\w+\s*=/m.test(text)) {
    try { specs = fromConfig(Bun.TOML.parse(text)) } catch { /* said below */ }
  } else if (/^[{["]/.test(text)) specs = fromConfig(parseJson(text))
  // A quoted program path starts like a piece of JSON.
  if (!specs.length && !/^[{[]/.test(text) && !/^https?:/i.test(text)) { const spec = fromCommand(text); if (spec) specs = [spec] }
  if (!specs.length) return { servers: [], problem: 'Kybern can’t read that. Paste the server’s link, its command, or the JSON from its setup guide.' }
  const names = [...taken]
  return { servers: specs.slice(0, 20).map((spec) => { const server = toServer(spec, names); names.push(server.draft.name); return server }) }
}

/** The draft with every stand-in replaced by what was entered. */
export function fillBlanks({ draft, blanks }: PastedServer, values: Readonly<Record<string, string>>): ServerDraft {
  const fill = (text: string, encode = false) => blanks.reduce((out, { text: blank }) => { const value = values[blank]?.trim(); return value ? out.replaceAll(blank, encode ? encodeURIComponent(value) : value) : out }, text)
  return { ...draft, url: fill(draft.url, true), args: fill(draft.args) }
}
