#!/usr/bin/env node
// A stand-in for Claude Code: it speaks the CLI's stream-json, answers by what the prompt says, and uses no model.
//   "say <text>"            answers with the text
//   "stream <n>"            n pieces of text, one every AGENT_PACE_MS, with a command after every forty
//   "stream <n> wait <f>"   the same, and waits half way until the file <f> is there
//   "ask <command>"         asks for permission to run a command, and says what was decided
import { randomUUID } from 'node:crypto'
import { existsSync, watch } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.99 (Claude Code)')
  process.exit(0)
}
if (args.includes('-p') || args[0] === 'auth') process.exit(0)
const option = name => {
  const at = args.findIndex(arg => arg === name || arg.startsWith(`${name}=`))
  return at < 0 ? undefined : args[at].includes('=') ? args[at].slice(name.length + 1) : args[at + 1]
}
const session = option('--session-id') ?? option('--resume') ?? randomUUID()
const pace = Number(process.env.AGENT_PACE_MS ?? 10)
const base = { session_id: session, parent_tool_use_id: null }
const usage = { input_tokens: 10, output_tokens: 5 }
const decided = new Map()
let started = false

const write = value => process.stdout.write(`${JSON.stringify(value)}\n`)
const paced = () => new Promise(resolve => setTimeout(resolve, pace))
const message = (id, content) => write({ type: 'assistant', ...base, uuid: randomUUID(), message: { id, role: 'assistant', model: 'claude-fake', content, usage } })
const event = value => write({ type: 'stream_event', ...base, event: value })

/** One message, piece by piece as the CLI streams it. */
async function stream(pieces) {
  const id = `msg_${randomUUID()}`
  event({ type: 'message_start', message: { id, role: 'assistant', model: 'claude-fake', content: [], usage } })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  let text = ''
  for await (const piece of pieces) {
    text += piece
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } })
    await paced()
  }
  event({ type: 'content_block_stop', index: 0 })
  event({ type: 'message_stop' })
  message(id, [{ type: 'text', text }])
}
function command(input, output) {
  const id = `toolu_${randomUUID()}`
  message(`msg_${randomUUID()}`, [{ type: 'tool_use', id, name: 'Bash', input: { command: input } }])
  write({ type: 'user', ...base, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output }] } })
}
const appears = file => new Promise(resolve => {
  const watcher = watch(dirname(file), () => existsSync(file) && done())
  const done = () => {
    watcher.close()
    resolve()
  }
  if (existsSync(file)) done()
})

async function turn(prompt) {
  if (!started) write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' })
  started = true
  const [, count, file] = /\bstream (\d+)(?: wait (\S+))?/.exec(prompt) ?? []
  const asked = /\bask (.+)/.exec(prompt)?.[1]
  const said = /\bsay (.+)/s.exec(prompt)?.[1]
  if (count) {
    const all = Number(count)
    for (let from = 0; from < all; from += 40) {
      await stream((async function* () {
        for (let n = from; n < Math.min(all, from + 40); n++) {
          if (file && n === Math.floor(all / 2)) await appears(file)
          yield `piece-${n} of the answer, `
        }
      })())
      if (from + 40 < all) command(`check --part ${from}`, `part ${from} is fine\n`.repeat(20))
    }
  } else if (asked) {
    const request_id = randomUUID()
    const answer = new Promise(resolve => decided.set(request_id, resolve))
    const id = `toolu_${randomUUID()}`
    message(`msg_${randomUUID()}`, [{ type: 'tool_use', id, name: 'Bash', input: { command: asked } }])
    write({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: asked }, tool_use_id: id, permission_suggestions: [] } })
    const { behavior } = await answer
    write({ type: 'user', ...base, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: behavior === 'allow' ? 'ran' : 'not run' }] } })
    await stream([`The command was ${behavior === 'allow' ? 'allowed' : 'denied'}.`])
  } else await stream([said ?? `Noted: ${prompt}`])
  write({ type: 'result', subtype: 'success', ...base, duration_ms: 1, total_cost_usd: 0, usage, is_error: false })
}

let last = Promise.resolve()
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue
  const frame = JSON.parse(line)
  if (frame.type === 'control_request') write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
  else if (frame.type === 'control_response') decided.get(frame.response?.request_id)?.(frame.response?.response ?? {})
  else if (frame.type === 'user') {
    const { content } = frame.message
    const prompt = typeof content === 'string' ? content : content.map(part => part.text ?? '').join(' ')
    last = last.then(() => turn(prompt))
  }
}
