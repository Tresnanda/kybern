// A settled reply whose ```ui block holds the Project components, read from a real daemon (`threads.commit`,
// `threads.compare`, `threads.diff`, `terminals.tail`), then the reader's answer to a `Choice` as the reply chip it
// sends: the bubble reads as the label, the daemon expands the rest for the agent only. A labelled Slider and a multiline
// TextField sit in the same block.
//   KYBERN_DATA_DIR=<scratch>   the daemon to read from (never ~/.kybern)
//   UI_THREAD=<id>              a thread of a project that is a git repository with three commits or more
//   UI_TERMINAL=<id>            a terminal of that thread
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { emptyThreadState, type Block } from '../../../../packages/kybern-client/src/transcript.ts'
import type { Thread } from '../../../../packages/kybern-client/src/types.ts'
import { replyParts } from '../../../../packages/kybern-client/src/userInput.ts'
import { connect, getState, set, subscribe } from '../state.ts'
import { WithFonts } from './fixtureFonts.tsx'
import { Transcript } from '../Transcript.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'

const threadId = process.env.UI_THREAD ?? ''
const terminalId = process.env.UI_TERMINAL ?? ''
const at = new Date().toISOString()
const source = `<Stack gap="sm">
  <Commit sha="HEAD~1" />
  <Diff base="HEAD~2" head="HEAD" />
  <Diff base="HEAD~2" path="validate.js" />
  <Terminal id="${terminalId}" lines={6} />
  <Slider label="Retries" min={0} max={10} value={3} />
  <TextField label="Notes for the reviewer" multiline placeholder="Anything they should check" />
  <Choice label="Which one?" options={["zod", "valibot"]} />
</Stack>`
const reply = `Here is what changed since the stub.\n\n\`\`\`ui\n${source}\n\`\`\`\n\nPick the library to keep.`
const answer = replyParts({ text: 'Use valibot for request validation.', label: 'Chose valibot', value: { library: 'valibot' } })

function show() {
  const thread = { ...(getState().threads.find(t => t.id === threadId) ?? { id: threadId, title: 'Kybern UI', project_id: 'fixture', provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', created_at: at, updated_at: at }), status: 'idle' } as Thread
  const blocks: Block[] = [
    { kind: 'user', id: 'u1', turnId: 't1', at, seq: 1, message: { parts: [{ type: 'text', text: 'What changed in validation?' }] } },
    { kind: 'assistant', id: 'a1#0', messageId: 'a1', segment: 0, turnId: 't1', at, seq: 2, origin: { kind: 'root' }, text: reply, thinking: '', complete: true },
    { kind: 'turn_end', id: 'end:t1', turnId: 't1', at, seq: 3, stopReason: 'end_turn', usage: {}, costUsd: null, durationMs: 1000, terminalMessageId: 'a1' } as unknown as Block,
    { kind: 'user', id: 'u2', turnId: 't2', at, seq: 4, message: { parts: answer } },
  ]
  set({ selectedId: thread.id, open: { ...emptyThreadState(), loaded: true, thread, blocks } })
}

// The connection reloads the open transcript when it opens: the fixture's blocks go in after that.
let shown = false
subscribe(() => {
  if (shown || getState().status !== 'open') return
  shown = true
  setTimeout(show, 1500)
})
void connect()

function Fixture() { const t = useTheme(); return <div testId="project-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}><Transcript /></div> }
render(<ThemeProvider><WithFonts><Fixture /></WithFonts></ThemeProvider>, { title: 'Kybern UI project rows', width: 1000, height: 900, focus: false })
process.stdin.on('end', () => process.exit(0))
