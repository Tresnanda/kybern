// The real transcript with a reply that streams a ```ui block through the real runtime (`transcript/stream.fixture.tsx`,
// with Kybern UI): prose, the block (a shared `UI_FIXTURES` source), more prose, then the turn settles and the block moves
// from the live row to the settled answer on the same session.
//   UI_EXAMPLE=<name>    the block (`UI_FIXTURES` or `UI_STRESS`; default runs-chart)
//   STREAM_STOP=<n>      stop after n steps (default: the whole reply); STREAM_COMPLETE=1 then settles the turn
//   STREAM_HOLD_MS=<ms>  with STREAM_STOP: hold there that long, then stream the rest (a check acts in the pause)
//   UI_LONG=<n>          n settled turns with a block each above the live one (long-thread perf)
//   UI_CONTROL=1         the same replies with every block as a plain code fence (the perf control)
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { emptyThreadState, type Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { getState, set } from '../state.ts'
import { Transcript } from '../Transcript.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { UI_FIXTURES } from '../../../../packages/kybern-client/src/ui/fixtures/index.ts'
import { demoReply } from './examples.ts'
import { WithFonts } from './fixtureFonts.tsx'

const at = new Date().toISOString()
const thread = { id: 'ui-stream-fixture', title: 'Kybern UI', project_id: 'fixture', provider: { kind: 'claude-code', instance: 'default' }, status: 'running', permission_mode: 'supervised', created_at: at, updated_at: at } as Thread
const name = process.env.UI_EXAMPLE ?? 'runs-chart'
const control = (text: string) => (process.env.UI_CONTROL === '1' ? text.replaceAll('```ui\n', '```tsx\n') : text)
const reply = control(demoReply(name))
const user: Block = { kind: 'user', id: 'u', turnId: 'turn', at, seq: 1000, message: { parts: [{ type: 'text', text: 'How are my 5K times trending?' }] } }
const answer: Block = { kind: 'assistant', id: 'a', messageId: 'a', segment: 0, turnId: 'turn', at, seq: 1001, origin: { kind: 'root' }, text: '', thinking: '', complete: false }

// Settled history for the long-thread workload: each turn a question, a reply with a block, and its end.
const history: Block[] = Array.from({ length: Number(process.env.UI_LONG ?? 0) }, (_, i): Block[] => {
  const example = UI_FIXTURES[i % UI_FIXTURES.length]!
  const turnId = `t${i}`, messageId = `m${i}`
  const text = control(`Turn ${i}: ${example.name}.\n\n\`\`\`ui\n${example.source.trim()}\n\`\`\`\n\nThat is the summary.`)
  return [
    { kind: 'user', id: `u${i}`, turnId, at, seq: i * 3 + 1, message: { parts: [{ type: 'text', text: `Show ${example.name}` }] } } as Block,
    { kind: 'assistant', id: `${messageId}#0`, messageId, segment: 0, turnId, at, seq: i * 3 + 2, origin: { kind: 'root' }, text, thinking: '', complete: true } as Block,
    { kind: 'turn_end', id: `end:${turnId}`, turnId, at, seq: i * 3 + 3, stopReason: 'end_turn', usage: {}, costUsd: null, durationMs: 1000, terminalMessageId: messageId } as unknown as Block,
  ]
}).flat()

set({ status: 'open', selectedId: thread.id, threads: [thread], open: { ...emptyThreadState(), loaded: true, thread, blocks: [...history, user, answer] } })
// Steps of about one line: a fence's opening tags complete one by one, as a model writes them.
const CHUNK = Number(process.env.STREAM_CHUNK ?? 48)
const steps = Math.ceil(reply.length / CHUNK)
let stopAt = Math.min(steps, Number(process.env.STREAM_STOP ?? steps))
const hold = Number(process.env.STREAM_HOLD_MS ?? 0)
let holding = false
let n = 0
const timer = setInterval(() => {
  if (holding) return
  if (n >= stopAt && hold && stopAt < steps) { holding = true; setTimeout(() => { holding = false; stopAt = steps }, hold); return }
  if (n >= stopAt) {
    if (process.env.STREAM_COMPLETE === '1' && !getState().open.blocks.some(b => b.kind === 'assistant' && b.id === 'a' && b.complete)) {
      const idle = { ...thread, status: 'idle' } as Thread
      const end = { kind: 'turn_end', id: 'end:turn', turnId: 'turn', at: new Date().toISOString(), seq: 1002, stopReason: 'end_turn', usage: {}, costUsd: null, durationMs: n * 300, terminalMessageId: 'a' } as unknown as Block
      set({ threads: [idle], open: { ...getState().open, thread: idle, blocks: [...history, user, { ...answer, text: reply.slice(0, n * CHUNK), complete: true }, end] } })
    }
    return
  }
  n++
  set({ open: { ...getState().open, blocks: [...history, user, { ...answer, text: reply.slice(0, n * CHUNK) }] } })
}, Number(process.env.STREAM_INTERVAL ?? 120))
function Fixture() { const t = useTheme(); return <div testId="stream-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}><Transcript /></div> }
render(<ThemeProvider><WithFonts><Fixture /></WithFonts></ThemeProvider>, { title: 'Kybern UI stream', width: 1100, height: Number(process.env.UI_WINDOW_HEIGHT ?? 900), focus: false })
process.stdin.on('end', () => { clearInterval(timer); process.exit(0) })
