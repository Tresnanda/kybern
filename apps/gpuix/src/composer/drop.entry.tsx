// The real app for `drop-anywhere.verify.ts`, with a line in: `POST /` moves a file drag over the window, step by step (the
// automation client only knows a finished drop), or splits a pane.
import '../native/local-build.ts'
import * as native from '@gpuix/native'

type Drag = { x: number; y: number; paths: string[]; phase: 'enter' | 'move' | 'end' }
const prototype = (native as unknown as { GpuixRenderer: { prototype: { applyBatch: (...args: unknown[]) => unknown; simulateFileDrag(x: number, y: number, paths: string[], phase: string): void } } }).GpuixRenderer.prototype
let renderer: typeof prototype | undefined
const applyBatch = prototype.applyBatch
prototype.applyBatch = function (this: typeof prototype, ...args) { renderer ??= this; return applyBatch.apply(this, args) }
Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.DROP_PORT),
  async fetch(request) {
    const body = await request.json() as { drag?: Drag; split?: { target: string; thread: string }; tab?: { thread: string; path: string }; close?: true; online?: string }
    if (body.drag) renderer!.simulateFileDrag(body.drag.x, body.drag.y, body.drag.paths, body.drag.phase)
    if (body.split) (await import('../split/store.ts')).splitPane(body.split.target, 'horizontal', body.split.thread)
    if (body.close) { const split = await import('../split/store.ts'); for (const pane of split.collectThreadPanes(split.getSplitRoot()).slice(1)) split.closePane(pane.id) }
    if (body.tab) (await import('../tabs/open.ts')).openTab(body.tab.thread, { kind: 'file', path: body.tab.path } as never)
    if (body.online) {
      const hub = (await import('../machines/index.ts')).machineHub()
      // As opening one of its threads does.
      await hub.reachMachine(body.online, 15_000).catch(() => {})
      const slot = hub.connections().find((c) => c.record.machineId === body.online)
      return Response.json({ route: slot?.client.status === 'open' ? slot.route?.kind : null })
    }
    return Response.json({ ok: true })
  },
})
await import('../main.tsx')
