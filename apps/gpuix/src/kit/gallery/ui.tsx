// Kybern UI blocks at the transcript's column width.
//   KIT_SECTION=ui-examples UI_PAGE=1|2         the shared ```ui sources (`UI_FIXTURES`) run by the real engine, six a page
//                                               (UI_WIDTH=<px> UI_ACROSS=<columns>)
//   KIT_SECTION=ui-stress UI_PAGE=1|2|3|4       sources that push on the layout (`ui/stress.ts`)
//   KIT_SECTION=ui-stream UI_EXAMPLE=<name>     one of them at four points of its source as it streams, side by side
//   KIT_SECTION=ui-catalog                      one of each catalog component (a hand-built tree, `ui/examples.ts`)
//   KIT_SECTION=ui-sheet UI_SHEET=<file.json>    a contact sheet of blocks agents wrote (`scripts/ui-eval/gallery.mjs`)
//   KIT_SECTION=ui-hand UI_PAGE=1|2             the ten hand-built trees (`fixtureSession`), five a page
// `bun scripts/ui-gallery-shots.ts <out> [dark|light|both]` captures them.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { useEffect, useMemo, type ComponentType } from 'react'
import type { UiHost } from '../../../../../packages/kybern-client/src/ui/contract.ts'
import { UI_FIXTURES } from '../../../../../packages/kybern-client/src/ui/fixtures/index.ts'
import { uiFixturePicture } from '../../../../../packages/kybern-client/src/ui/fixtures/pictures.ts'
import { useTheme, Label } from '../../ui.tsx'
import { tempImageFolder } from '../../transcript/imageFiles.ts'
import { createGpuixUiSession } from '../../ui/engine/index.ts'
import { catalogProgram, UI_EXAMPLES } from '../../ui/examples.ts'
import { fixtureSession, type FixtureProgram } from '../../ui/fixture.ts'
import { UI_STRESS } from '../../ui/stress.ts'
import { UiBlockView } from '../../ui/UiBlock.tsx'

const HOST: UiHost = { act() {}, environment: () => ({ dark: true, reducedMotion: true, width: 560 }) }

/** The pictures of the fixtures, and any file a contact sheet names by its whole path. */
function picture(src: string): string | null {
  if (path.isAbsolute(src)) return existsSync(src) ? src : null
  const bytes = uiFixturePicture(src), file = path.join(tempImageFolder(), path.basename(src))
  if (!bytes) return null
  if (!existsSync(file)) writeFileSync(file, bytes)
  return file
}

/** A block run by the engine from `source` (`complete` false: a stream cut there). */
function RealBlock({ source, complete = true, width, title }: { source: string; complete?: boolean; width: number; title?: string }) {
  const t = useTheme()
  const session = useMemo(() => createGpuixUiSession(HOST), [])
  useEffect(() => { session.update(source, complete) }, [session, source, complete])
  useEffect(() => () => session.dispose(), [session])
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width, flexShrink: 0 }}>
    {title && <Label color={t.textTertiary} size={12}>{title}</Label>}
    <UiBlockView session={session} width={width} source={source} threadId={null} streaming={!complete} picture={picture} />
  </div>
}

/** The transcript's reply column (736) less its row padding. */
const COLUMN = 680

function Block({ program, reveal, width = COLUMN, title }: { program: FixtureProgram; reveal?: number; width?: number; title?: string }) {
  const t = useTheme()
  const session = useMemo(() => fixtureSession(program, reveal === undefined ? {} : { streaming: true, reveal }), [program, reveal])
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width, flexShrink: 0 }}>
    {title && <Label color={t.textTertiary} size={12}>{title}</Label>}
    <UiBlockView session={session} width={width} threadId={null} />
  </div>
}

function Catalog() {
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', justifyContent: 'center', padding: 32 }}>
    <Block program={catalogProgram} width={760} />
  </div>
}

function Examples() {
  const page = Number(process.env.UI_PAGE ?? 1)
  const shown = UI_FIXTURES.slice((page - 1) * 6, page * 6)
  const width = Number(process.env.UI_WIDTH ?? 560), across = Number(process.env.UI_ACROSS ?? 2)
  const columns = Array.from({ length: across }, (_, c) => shown.filter((_, i) => i % across === c))
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', justifyContent: 'center', alignItems: 'flex-start', gap: 48, padding: 32 }}>
    {columns.map((column, c) => <div key={c} style={{ display: 'flex', flexDirection: 'column', gap: 44 }}>
      {column.map(f => <RealBlock key={f.name} source={f.source} width={width} title={f.name} />)}
    </div>)}
  </div>
}

/** Sources that push on the layout: long words, empty and long tables, deep nesting, charts of every size. `UI_WIDTH` narrows them. */
function Stress() {
  const page = Number(process.env.UI_PAGE ?? 1), width = Number(process.env.UI_WIDTH ?? 360), across = Number(process.env.UI_ACROSS ?? 3)
  const shown = UI_STRESS.filter(s => s.page === page)
  const columns = Array.from({ length: across }, (_, c) => shown.filter((_, i) => i % across === c))
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', justifyContent: 'center', alignItems: 'flex-start', gap: 40, padding: 28 }}>
    {columns.map((column, c) => <div key={c} style={{ display: 'flex', flexDirection: 'column', gap: 36 }}>
      {column.map(s => <RealBlock key={s.name} source={s.source} width={width} title={s.name} />)}
    </div>)}
  </div>
}

/** Columns of blocks from a file, `{ width, columns: [{ caption, source }][] }`, each with its caption under it. */
function Sheet() {
  const t = useTheme()
  const { width, columns } = useMemo(() => JSON.parse(readFileSync(process.env.UI_SHEET!, 'utf8')) as { width: number; columns: { caption: string; source: string }[][] }, [])
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 48, padding: 32 }}>
    {columns.map((column, c) => <div key={c} style={{ display: 'flex', flexDirection: 'column', gap: 44 }}>
      {column.map((block, i) => <div key={i} testId={`ui-sheet-${c}-${i}`} style={{ display: 'flex', flexDirection: 'column', gap: 8, width, flexShrink: 0 }}>
        <RealBlock source={block.source} width={width} />
        <Label color={t.textTertiary} size={12}>{block.caption}</Label>
      </div>)}
    </div>)}
  </div>
}

function Hand() {
  const page = Number(process.env.UI_PAGE ?? 1)
  const names = Object.keys(UI_EXAMPLES).slice((page - 1) * 5, page * 5)
  // Two columns, filled top to bottom, so tall blocks do not leave holes.
  const columns = [names.filter((_, i) => i % 2 === 0), names.filter((_, i) => i % 2 === 1)]
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', justifyContent: 'center', alignItems: 'flex-start', gap: 48, padding: 32 }}>
    {columns.map((column, c) => <div key={c} style={{ display: 'flex', flexDirection: 'column', gap: 44 }}>
      {column.map(name => <Block key={name} program={UI_EXAMPLES[name]!.program} width={560} title={UI_EXAMPLES[name]!.title} />)}
    </div>)}
  </div>
}

/** The same source cut at four points: what the reader sees as it streams (open elements draw with what they have). */
function Stream() {
  const name = process.env.UI_EXAMPLE ?? 'test-durations'
  const source = (UI_FIXTURES.find(f => f.name === name) ?? UI_FIXTURES[0]!).source
  // Nothing draws before the block's script closes; the cuts fall after it, between its elements.
  const after = source.indexOf('</script>') + 9
  const cuts = [0.15, 0.45, 0.8, 1].map(r => Math.round(after + (source.length - after) * r))
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 28, padding: 28 }}>
    {cuts.map((cut, i) => <RealBlock key={i} source={source.slice(0, cut)} complete={i === cuts.length - 1} width={290} title={i === cuts.length - 1 ? 'Complete' : `${Math.round((cut / source.length) * 100)}% of the source`} />)}
  </div>
}

/** The hand-built trees streamed node by node (`fixtureSession` reveal), for layout without the runtime. */
function HandStream() {
  const program = UI_EXAMPLES[process.env.UI_EXAMPLE ?? 'test-durations']!.program
  const total = fixtureSession(program).total
  const stops = [Math.max(1, Math.round(total * 0.15)), Math.round(total * 0.45), Math.round(total * 0.75), total]
  return <div testId="ui-gallery" style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 28, padding: 28 }}>
    {stops.map((count, i) => <Block key={i} program={program} reveal={i === stops.length - 1 ? undefined : count} width={290} title={i === stops.length - 1 ? 'Complete' : `${count} of ${total} nodes`} />)}
  </div>
}

export const sections: Record<string, ComponentType> = { 'ui-catalog': Catalog, 'ui-examples': Examples, 'ui-stress': Stress, 'ui-stream': Stream, 'ui-sheet': Sheet, 'ui-hand': Hand, 'ui-hand-stream': HandStream }
