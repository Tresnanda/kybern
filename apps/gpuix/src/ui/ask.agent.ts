#!/usr/bin/env bun
// A stand-in for Claude Code that asks with `kybern_ask_user`, for `ask.verify.ts`. It speaks the CLI's stream-json, calls
// the scratch daemon's own MCP endpoint as Claude would, and reads the answer back in its reply. No model, no account.
//   "ask <name>": the question `ASKS[name]`; "narrate" says and does something around it.
import { readFileSync } from 'node:fs'
import { ASKS } from './ask.questions.ts'

const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.99 (Claude Code)'); process.exit(0) }
if (args.includes('-p')) process.exit(0)
const option = (name: string) => { const at = args.findIndex(a => a === name || a.startsWith(`${name}=`)); return at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.slice(name.length + 1) : args[at + 1] }
const session = option('--session-id') ?? option('--resume') ?? crypto.randomUUID()
const config = option('--mcp-config')
const server = config ? JSON.parse(readFileSync(config, 'utf8')).mcpServers.kybern as { url: string; headers: Record<string, string> } : null

const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
const base = { session_id: session, parent_tool_use_id: null }
const usage = { input_tokens: 10, output_tokens: 5 }
let calls = 0
async function mcp(method: string, params: unknown) {
  const response = await fetch(server!.url, { method: 'POST', headers: { ...server!.headers, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++calls, method, params }), signal: AbortSignal.timeout(3_600_000) })
  const body = await response.json() as { result?: { content?: { text?: string }[] }; error?: { message: string } }
  return body.error ? `Error: ${body.error.message}` : body.result?.content?.map(part => part.text ?? '').join('\n') ?? ''
}
const assistant = (content: unknown[]) => write({ type: 'assistant', ...base, uuid: crypto.randomUUID(), message: { id: `msg_${crypto.randomUUID()}`, role: 'assistant', model: 'claude-fake', content, usage } })
const say = (text: string) => assistant([{ type: 'text', text }])
async function tool(name: string, input: unknown, run: () => Promise<string>) {
  const id = `toolu_${crypto.randomUUID()}`
  assistant([{ type: 'tool_use', id, name, input }])
  const content = await run()
  write({ type: 'user', ...base, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  return content
}
let started = false
async function turn(prompt: string) {
  if (!started) { started = true; write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' }) }
  const name = /\bask ([\w-]+)/.exec(prompt)?.[1]
  const narrate = prompt.includes('narrate')
  if (name && ASKS[name] && server) {
    if (narrate) { say('I will look at the project first.'); await tool('Bash', { command: 'git diff --stat' }, async () => '3 files changed') }
    await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ask-agent', version: '1' } })
    const answer = await tool('mcp__kybern__kybern_ask_user', ASKS[name], () => mcp('tools/call', { name: 'kybern_ask_user', arguments: ASKS[name] }))
    if (narrate) { say('Good, going on with that.'); await tool('Bash', { command: 'cargo check' }, async () => { await Bun.sleep(4000); return 'Finished' }) }
    say(`The answer came back as \`${answer.replaceAll('`', "'").replace(/\s+/g, ' ')}\`.`)
  } else say(`Noted: ${prompt.slice(0, 200)}`)
  write({ type: 'result', subtype: 'success', ...base, duration_ms: 1000, total_cost_usd: 0, usage, is_error: false })
}
let rest = ''
for await (const chunk of Bun.stdin.stream()) {
  const lines = (rest + new TextDecoder().decode(chunk)).split('\n')
  rest = lines.pop()!
  for (const line of lines) {
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    if (frame.type === 'control_request') write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
    else if (frame.type === 'user') void turn(typeof frame.message.content === 'string' ? frame.message.content : frame.message.content.map((part: { text?: string }) => part.text ?? '').join(' '))
  }
}
