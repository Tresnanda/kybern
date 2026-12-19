// Captures the Usage report and the context popover on fixture data (`src/kit/gallery/usage.tsx`) to PNGs.
//   bun scripts/usage-shots.ts <out-dir> [fixture,…|all] [dark|light|both] [contrast|transparency|none]
// Each fixture is a window of its own; `context` is the popover's states. Every window gets a scratch data dir
// (<out-dir>/data-<plan>) holding the monthly plan cost it shows, so nothing reads or writes `~/.kybern`.
import path from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { launchFixture } from '../native/frame-harness.ts'

const out = process.argv[2] ?? 'usage-shots'
const REPORTS = ['normal', 'large-month', 'mixed', 'partial', 'subagents', 'all-time', 'empty']
const wanted = (process.argv[3] ?? 'all') === 'all' ? [...REPORTS, 'context'] : process.argv[3]!.split(',')
const themes = (process.argv[4] ?? 'both') === 'both' ? ['light', 'dark'] : [process.argv[4]!]
const display = process.argv[5] ?? 'none'
mkdirSync(out, { recursive: true })
/** The monthly plan cost each fixture shows; the others show the prompt to set one. */
const PLAN: Record<string, number> = { normal: 200, 'large-month': 200, mixed: 100, 'all-time': 200 }
const HEIGHT: Record<string, number> = { normal: 1080, 'large-month': 1240, mixed: 1360, partial: 1300, subagents: 1280, 'all-time': 1240, empty: 560, context: 560 }

for (const name of wanted) for (const theme of themes) {
  const env: Record<string, string> = {
    KIT_SECTION: name === 'context' ? 'usage-context' : 'usage',
    USAGE_FIXTURE: name,
    KIT_SIZE: name === 'context' ? `${304 * 5 + 24 * 4 + 56}x${HEIGHT[name]}` : `1100x${HEIGHT[name] ?? 1200}`,
    GPUIX_BACKGROUND: '1',
    KYBERN_APPEARANCE: theme,
    KYBERN_OPAQUE: '1',
    KYBERN_REDUCED_MOTION: '1',
    KYBERN_DATA_DIR: dataDir(PLAN[name] ?? null),
    KYBERN_CLIENT_CONFIG_DIR: path.join(out, 'client'),
    ...(display === 'contrast' ? { KYBERN_INCREASED_CONTRAST: '1' } : display === 'transparency' ? { KYBERN_REDUCED_TRANSPARENCY: '1' } : {}),
  }
  const f = await launchFixture(path.join(import.meta.dir, 'kit9-gallery-entry.tsx'), env)
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await Bun.sleep(800)
    const file = path.join(out, `${name === 'context' ? 'context' : `usage-${name}`}-${theme}${display === 'none' ? '' : `-${display}`}.png`)
    await f.app.screenshot({ path: file })
    console.log(file)
  } finally { await f.close() }
}
process.exit(0)

function dataDir(plan: number | null): string {
  const dir = path.resolve(out, `data-${plan ?? 'none'}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'gpuix-ui.json'), JSON.stringify(plan ? { 'usage.plan-cost': plan } : {}))
  return dir
}
