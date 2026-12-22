// Contact sheets of ```ui blocks, light and dark: what `scripts/ui-eval/gallery.mjs` runs on a pass.
//   bun scripts/ui-sheet-shots.ts <blocks.json> <out-dir> [dark|light|both]      blocks.json: [{ caption, source }]
//
// The first window measures every block, the rest each draw one sheet: two columns at the transcript's width, filled in
// order. The launcher isolates every window from the user's own daemon, settings, sign-ins and machines.
import path from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { launchFixture } from '../src/requests/harness.ts'

interface Block { caption: string; source: string }
const [from, out = 'ui-sheets', which = 'both'] = process.argv.slice(2)
if (!from) { console.error('usage: bun scripts/ui-sheet-shots.ts <blocks.json> <out-dir> [dark|light|both]'); process.exit(2) }
const blocks = JSON.parse(readFileSync(from, 'utf8')) as Block[]
/** The transcript's reply column, and how tall a sheet may grow before the next one starts. */
const WIDTH = Number(process.env.UI_WIDTH ?? 680), ACROSS = Number(process.env.UI_ACROSS ?? 2), TALL = 2000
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

try {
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
