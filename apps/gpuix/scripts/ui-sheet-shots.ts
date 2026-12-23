// Contact sheets of ```ui blocks, light and dark: what `scripts/ui-eval/gallery.mjs` runs on a pass.
//   bun scripts/ui-sheet-shots.ts <blocks.json> <out-dir> [dark|light|both]      blocks.json: [{ caption, source }]
//   UI_WIDTHS=280,440,680 bun scripts/ui-sheet-shots.ts <blocks.json> <out-dir> check      no pictures: rule breaks, by width
//
// `check` reads what was laid out and names what no width may do: a part past the edge of what holds it, a word or a label cut,
// cards of one row at different heights, two hairlines with nothing between them, and a choice that moves the cards it is made on.
//
// The first window measures every block, the rest each draw one sheet: two columns at the transcript's width, filled in
// order. The launcher isolates every window from the user's own daemon, settings, sign-ins and machines.
import path from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { launchFixture } from '../src/requests/harness.ts'

import type { TreeNode } from '@gpuix/react/automation'
import { longestWord } from '../src/ui/render/fit.ts'

interface Block { caption: string; source: string }
const [from, out = 'ui-sheets', which = 'both'] = process.argv.slice(2)
if (!from) { console.error('usage: bun scripts/ui-sheet-shots.ts <blocks.json> <out-dir> [dark|light|both]'); process.exit(2) }
const blocks = JSON.parse(readFileSync(from, 'utf8')) as Block[]
/** The transcript's reply column, and how tall a sheet may grow before the next one starts. */
let WIDTH = Number(process.env.UI_WIDTH ?? 680)
const ACROSS = Number(process.env.UI_ACROSS ?? 2), TALL = 2000
const PAD = 32, GAP = 48, ROW = 44
mkdirSync(out, { recursive: true })
const scratch = mkdtempSync(path.join(path.resolve(out), '.scratch-'))
const dir = (name: string) => { const d = path.join(scratch, name); mkdirSync(d, { recursive: true }); return d }
const noHosts = path.join(scratch, 'ssh_config')
writeFileSync(noHosts, '')
const ISOLATED = {
  KYBERN_DATA_DIR: dir('data'), KYBERN_CLIENT_CONFIG_DIR: dir('client'), KYBERN_GPUIX_CREDENTIALS_DIR: dir('credentials'), KYBERN_SSH_CONFIG: noHosts,
  KYBERN_GPUIX_ENVIRONMENT: 'local', KYBERN_URL: '', KYBERN_TOKEN: '', KYBERN_NO_ACTIVATE: '1', GPUIX_BACKGROUND: '1', KYBERN_OPAQUE: '1', KYBERN_REDUCED_MOTION: '1',
}

async function sheet<T>(columns: Block[][], height: number, theme: string, use: (app: Awaited<ReturnType<typeof launchFixture>>['app']) => Promise<T>): Promise<T> {
  const file = path.join(scratch, 'sheet.json')
  writeFileSync(file, JSON.stringify({ width: WIDTH, columns }))
  const width = PAD * 2 + WIDTH * columns.length + GAP * (columns.length - 1)
  const f = await launchFixture(path.join(import.meta.dir, 'kit9-gallery-entry.tsx'), { ...ISOLATED, KIT_SECTION: 'ui-sheet', UI_SHEET: file, KIT_SIZE: `${width}x${Math.ceil(height)}`, KYBERN_APPEARANCE: theme })
  try {
    await f.app.getByTestId('ui-gallery').waitFor({ timeoutMs: 60_000 })
    // Blocks run in the sandbox and code is highlighted in a worker: both settle well inside this.
    await Bun.sleep(1500 + blocks.length * 20)
    // On a busy machine they may not: only its caption stands (26 pt) until it draws. One that never does fails the sheet.
    for (const [c, column] of columns.entries()) for (const [i, block] of column.entries()) {
      for (let wait = 0; (await patient(() => f.app.getByTestId(`ui-sheet-${c}-${i}`).bounds())).height < 36; wait++) {
        if (wait > 60) throw new Error(`${block.caption} drew nothing in 30 seconds`)
        await Bun.sleep(500)
      }
    }
    return await use(f.app)
  } finally { await f.close() }
}

/** The addon gives each call 2 seconds. A tall sheet drawn in software on a busy machine can miss that once or twice. */
async function patient<T>(call: () => Promise<T>, tries = 6): Promise<T> {
  try { return await call() } catch (error) {
    if (tries <= 1) throw error
    await Bun.sleep(1000)
    return patient(call, tries - 1)
  }
}

// ─── The check ────────────────────────────────────────────────────────────

// The live tree carries ids, text and bounds, no styles: a card to press is the one with a `-edge` part, what may be wider than its
// place holds a `-pan`, and a line's height tells its type size.
type Box = NonNullable<TreeNode['bounds']>
const right = (b: Box) => b.x + b.width, bottom = (b: Box) => b.y + b.height
const says = (node: TreeNode): string => node.text || (node.children ?? []).map(says).join('')
const isCard = (node: TreeNode) => (node.children ?? []).some(child => child.testId === `${node.testId}-edge`)
const cardsIn = (node: TreeNode): TreeNode[] => (isCard(node) ? [node] : (node.children ?? []).flatMap(cardsIn))
const SIZE_OF: Record<number, number> = { 12: 9, 13: 9, 14: 10, 15: 11, 16: 12, 17: 12, 18: 12, 19: 13, 20: 14, 22: 14, 23: 17, 28: 22, 30: 24 }
/** The smallest type that fills this height in whole lines: a guess that never cries wolf. */
const sizeOf = (height: number) => Object.entries(SIZE_OF).filter(([line]) => height >= +line - 0.6 && Math.abs(height / +line - Math.round(height / +line)) * +line < 0.6).reduce((least, [, size]) => Math.min(least, size), 24) % 24 || 9

/** What a laid-out block breaks. */
function faults(block: TreeNode): string[] {
  const out = new Set<string>()
  const lines: Box[] = [], words: Box[] = []
  const walk = (node: TreeNode, parent: Box, part: Box, pans: boolean, plot = false) => {
    const box = node.bounds
    if (!box || box.width <= 0) return
    const text = node.type === 'text' ? node.text ?? '' : '', name = () => JSON.stringify(says(node).slice(0, 48) || node.testId || node.type)
    if (!pans && Math.abs(box.x - parent.x) < 0.5 && box.width > parent.width + 1.5) out.add(`wider than its place by ${Math.round(box.width - parent.width)}: ${name()}`)
    if (text.trim()) {
      words.push(box)
      if (!pans && right(box) > right(part) + 1.5) out.add(`past the edge by ${Math.round(right(box) - right(part))}: ${name()}`)
      // The estimate runs a few percent wide, and a word longer than any column has to break somewhere.
      const need = longestWord(text, sizeOf(box.height)) * 0.94
      if (text.trim().length > 1 && !/\S{30}/.test(text) && need > box.width + (text.trim().length > 3 ? 1 : 4)) out.add(`a word cut: ${name()} has ${Math.round(box.width)} of ${Math.round(need)}`)
    }
    if (Math.abs(box.height - 1) < 0.1 && box.width > 100 && !plot) lines.push(box)
    const cards = (node.children ?? []).map(cardsIn)
    if (cards.length > 1 && cards.every(list => list.length === 1)) {
      const [first, ...rest] = cards.map(list => list[0]!.bounds!)
      if (rest.some(card => Math.abs(card.y - first!.y) < 1 && Math.abs(card.height - first!.height) > 1)) out.add(`cards of one row at heights ${[first!, ...rest].map(c => Math.round(c.height)).join(', ')}`)
    }
    for (const child of node.children ?? []) walk(child, box, /^ui-[^-]+$/.test(node.testId ?? '') ? box : part, pans || !!node.testId?.endsWith('-pan'), plot || !!node.testId?.endsWith('-plot'))
  }
  walk(block, block.bounds!, block.bounds!, false)
  lines.sort((a, b) => a.y - b.y).forEach((line, i) => {
    const above = lines[i - 1]
    if (above && line.y - above.y < 60 && Math.abs(line.x - above.x) < 2 && Math.abs(line.width - above.width) < 2 && !words.some(w => bottom(w) > above.y && w.y < line.y && w.x < right(line) && right(w) > line.x)) out.add('two hairlines with nothing between them')
  })
  return [...out]
}

async function check(widths: number[]) {
  let total = 0
  for (const width of widths) {
    WIDTH = width
    await sheet([blocks], 800, 'dark', async app => {
      const under = (n: TreeNode, i: number): TreeNode | undefined => (n.testId === `ui-sheet-0-${i}` ? n.children![0] : (n.children ?? []).reduce<TreeNode | undefined>((hit, c) => hit ?? under(c, i), undefined))
      const all = async () => (await patient(() => app.call('getTree', {}))).tree!
      const first = await all()
      for (const [i, block] of blocks.entries()) {
        const before = under(first, i)!, found = faults(before)
        // Choosing: every card keeps its place and its size, whichever is taken.
        const cards = cardsIn(before)
        const at = (list: TreeNode[]) => list.map(c => { const b = c.bounds!, o = list[0]!.bounds!; return [b.x - o.x, b.y - o.y, b.width, b.height].map(Math.round).join(' ') })
        for (const card of cards.length > 3 ? [cards[1]!, cards.at(-1)!] : cards) {
          await patient(() => app.call('keystrokes', { keys: 'enter', elementId: card.id }))
          await Bun.sleep(80)
          const after = cardsIn(under(await all(), i)!)
          if (after.length === cards.length && at(after).join() !== at(cards).join()) { found.push(`choosing ${JSON.stringify(says(card).slice(0, 30))} moves its cards`); break }
        }
        total += found.length
        for (const fault of found) console.log(`${width}\t${block.caption}\t${fault}`)
      }
    })
  }
  console.log(`${total} rule breaks in ${blocks.length} blocks at ${widths.join(', ')}`)
  process.exitCode = total ? 1 : 0
}

try {
  if (which === 'check') { await check((process.env.UI_WIDTHS ?? String(WIDTH)).split(',').map(Number)); process.exit() }
  const heights = await sheet([blocks], 800, 'light', async app => {
    const all: number[] = []
    for (let i = 0; i < blocks.length; i++) all.push((await patient(() => app.getByTestId(`ui-sheet-0-${i}`).bounds())).height)
    return all
  })
  const sheets: { columns: Block[][]; tall: number[] }[] = []
  blocks.forEach((block, i) => {
    const need = heights[i]! + ROW
    let last = sheets.at(-1)
    let at = last ? last.tall.indexOf(Math.min(...last.tall)) : 0
    if (!last || (last.tall[at]! > 0 && last.tall[at]! + need > TALL)) { sheets.push(last = { columns: Array.from({ length: ACROSS }, () => []), tall: Array(ACROSS).fill(0) }); at = 0 }
    last.columns[at]!.push(block)
    last.tall[at]! += need
  })
  let cut = 0
  for (const theme of which === 'both' ? ['light', 'dark'] : [which]) for (const [n, s] of sheets.entries()) {
    const file = path.join(out, `sheet-${n + 1}-${theme}.png`)
    const columns = s.columns.filter(c => c.length)
    const height = Math.ceil(Math.max(...s.tall) - ROW + PAD * 2)
    await sheet(columns, height, theme, app => patient(() => app.screenshot({ path: file })))
    // A PNG's size is in its header. A screen smaller than the sheet cuts it, which must not pass for a short block.
    const png = readFileSync(file), drawn = png.readUInt32BE(20)
    if (drawn < height) { cut++; console.error(`${file} is cut: ${drawn} of ${height} px (the screen is too small)`) } else console.log(file)
  }
  process.exitCode = cut ? 1 : 0
} finally { rmSync(scratch, { recursive: true, force: true }) }
process.exit()
