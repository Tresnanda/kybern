// The real transcript with one reply that holds a ```ui block, written the way a model writes it. `scripts/ui-perf.ts` drives it.
//   UI_PERF_REPLY=<file.md>   the whole reply
//   UI_PERF_RATE=<chars/s>    how fast it is written (default 400, about 100 tokens a second), in a store update every 50 ms
// Reports on stderr, one `[ui-perf] {…}` a phase: what the JS thread did (on macOS it is also the UI thread).
import '../src/native/local-build.ts'
import { Profiler, useEffect } from 'react'
import { readFileSync } from 'node:fs'
import { render, useGpuixRequired } from '@gpuix/react'
import { emptyThreadState, type Block } from '../../../packages/kybern-client/src/transcript.ts'
import type { Thread } from '../../../packages/kybern-client/src/types.ts'
import { installFrameSource } from '../src/native/frame.ts'
import { installUiFont } from '../src/platform/fonts.ts'
import { getState, set } from '../src/state.ts'
import { Transcript } from '../src/Transcript.tsx'
import { ThemeProvider, useTheme } from '../src/ui.tsx'

const REPLY = readFileSync(process.env.UI_PERF_REPLY!, 'utf8')
const RATE = Number(process.env.UI_PERF_RATE ?? 400), EVERY = 50
const at = new Date().toISOString()
const thread = { id: 'ui-perf', title: 'UI perf', project_id: 'fixture', provider: { kind: 'claude-code', instance: 'default' }, status: 'running', permission_mode: 'supervised', created_at: at, updated_at: at } as Thread
const user: Block = { kind: 'user', id: 'u', turnId: 'turn', at, seq: 1, message: { parts: [{ type: 'text', text: 'Show me.' }] } }
const answer: Block = { kind: 'assistant', id: 'a', messageId: 'a', segment: 0, turnId: 'turn', at, seq: 2, origin: { kind: 'root' }, text: '', thinking: '', complete: false }
set({ status: 'open', selectedId: thread.id, threads: [thread], open: { ...emptyThreadState(), loaded: true, thread, blocks: [user, answer] } })

// How long the thread was busy past a 4 ms timer: what stops a click, a scroll and (on macOS) the cursor.
const blank = () => ({ from: performance.now(), late: [] as number[], commits: 0, reactMs: 0, batches: 0, batchBytes: 0, batchMs: 0, cpu: process.cpuUsage() })
let seen = blank()
let last = performance.now()
setInterval(() => { const now = performance.now(); seen.late.push(Math.max(0, now - last - 4)); last = now }, 4)
function report(phase: string) {
  const late = [...seen.late].sort((a, b) => a - b), at = (p: number) => +(late[Math.min(late.length - 1, Math.floor(p * late.length))] ?? 0).toFixed(1)
  const ms = performance.now() - seen.from, cpu = process.cpuUsage(seen.cpu)
  console.error('[ui-perf]', JSON.stringify({ phase, ms: Math.round(ms), longest: at(1), p99: at(0.99), over16: late.filter(l => l > 16).length, over50: late.filter(l => l > 50).length, blocked: Math.round(late.filter(l => l > 4).reduce((a, b) => a + b, 0)),
    commits: seen.commits, reactMs: Math.round(seen.reactMs), batches: seen.batches, batchKB: Math.round(seen.batchBytes / 1024), batchMs: Math.round(seen.batchMs), cpuMs: Math.round((cpu.user + cpu.system) / 1000) }))
  seen = blank()
}
function Count() {
  const renderer = useGpuixRequired() as unknown as { applyBatch?: (...args: unknown[]) => unknown }
  useEffect(() => {
    installFrameSource(renderer)
    installUiFont(renderer as never)
    const apply = renderer.applyBatch?.bind(renderer)
    if (apply) renderer.applyBatch = (...args) => {
      const t0 = performance.now()
      try { return apply(...args) } finally { seen.batches++; seen.batchMs += performance.now() - t0; const a = args[0] as { length?: number }; seen.batchBytes += a?.length ?? 0 }
    }
  }, [renderer])
  return null
}

let written = 0
const step = Math.max(1, Math.round((RATE * EVERY) / 1000))
let writing: ReturnType<typeof setInterval> | undefined
function write() {
  seen = blank()
  writing = setInterval(() => {
    written = Math.min(REPLY.length, written + step)
    set({ open: { ...getState().open, blocks: [user, { ...answer, text: REPLY.slice(0, written) }] } })
    if (written < REPLY.length) return
    clearInterval(writing)
    setTimeout(() => {
      report('stream')
      const idle = { ...thread, status: 'idle' } as Thread
      const end = { kind: 'turn_end', id: 'end:turn', turnId: 'turn', at: new Date().toISOString(), seq: 3, stopReason: 'end_turn', usage: {}, costUsd: null, durationMs: 1000, terminalMessageId: 'a' } as unknown as Block
      set({ threads: [idle], open: { ...getState().open, thread: idle, blocks: [user, { ...answer, text: REPLY, complete: true }, end] } })
      setTimeout(() => report('settle'), 1500)
    }, 400)
  }, EVERY)
}
// The driver brackets each interaction with F13 (start) and F14 (`<phase>` is the driver's to name).
function App() {
  const t = useTheme()
  return <div testId="stream-ready" tabIndex={0} autoFocus onKeyDown={(e: { key?: string }) => { if (e.key === 'f13') seen = blank(); if (e.key === 'f14') report('interact'); if (e.key === 'f15') write() }}
    style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}><Count />
    <Profiler id="transcript" onRender={(_id, _phase, actual) => { seen.commits++; seen.reactMs += actual }}><Transcript /></Profiler></div>
}
render(<ThemeProvider><App /></ThemeProvider>, { title: 'UI perf', width: 1100, height: 900, focus: false })
process.stdin.on('end', () => process.exit(0))
