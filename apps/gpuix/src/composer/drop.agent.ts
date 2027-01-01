#!/usr/bin/env bun
// A stand-in for Claude Code for `drop-anywhere.verify.ts`: it answers every message, and writes what it was sent to
// `$KYBERN_DATA_DIR/heard.jsonl` with the bytes of the files the message names. No model, no account.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.99 (Claude Code)'); process.exit(0) }
if (args.includes('-p')) process.exit(0)
const session = args[args.findIndex((a) => a === '--session-id' || a === '--resume') + 1] ?? crypto.randomUUID()
const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
const base = { session_id: session, parent_tool_use_id: null }
const usage = { input_tokens: 10, output_tokens: 5 }
type Part = { type: string; text?: string; source?: { media_type: string; data: string } }
const digest = (bytes: Uint8Array) => ({ size: bytes.length, sha: createHash('sha256').update(bytes).digest('hex') })
let started = false
function turn(content: string | Part[]) {
  if (!started) { started = true; write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' }) }
  const parts: Part[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  const text = parts.map((part) => part.text ?? '').join('')
  const files = [...text.matchAll(/\[attached file (.+?), read it at (.+?)\]/g)].map(([, name, at]) => ({ name, path: at, ...(existsSync(at!) ? digest(readFileSync(at!)) : { missing: true }) }))
  const images = parts.flatMap((part) => (part.source ? [{ type: part.source.media_type, ...digest(Buffer.from(part.source.data, 'base64')) }] : []))
  appendFileSync(path.join(process.env.DROP_HEARD!, 'heard.jsonl'), `${JSON.stringify({ text, files, images })}\n`)
  write({ type: 'assistant', ...base, uuid: crypto.randomUUID(), message: { id: `msg_${crypto.randomUUID()}`, role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: text.includes('long answer') ? LONG : 'Got it.' }], usage } })
  write({ type: 'result', subtype: 'success', ...base, duration_ms: 1000, total_cost_usd: 0, usage, is_error: false })
}
const LONG = Array.from({ length: 6 }, (_, i) => `### ${['What changed', 'Why the cache missed', 'The fix', 'Tests', 'What to watch', 'Next'][i]}\n\nThe session store reads the project list once per connection, so a rename on another machine shows after the next reconnect. The change moves that read behind the list event and keeps the last answer until a newer one arrives.\n\n- \`sessions.ts\` holds the list and its cursor\n- \`events.ts\` drops anything older than the cursor\n\n\`\`\`ts\nexport function renamed(list: Project[], next: Project) {\n  return list.map((p) => (p.id === next.id ? { ...p, name: next.name } : p))\n}\n\`\`\`\n`).join('\n')
let rest = ''
for await (const chunk of Bun.stdin.stream()) {
  const lines = (rest + new TextDecoder().decode(chunk)).split('\n')
  rest = lines.pop()!
  for (const line of lines) {
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    if (frame.type === 'control_request') write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
    else if (frame.type === 'user') turn(frame.message.content)
  }
}
