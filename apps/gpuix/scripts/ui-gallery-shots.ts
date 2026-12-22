// Captures the Kybern UI gallery sections (`src/kit/gallery/ui.tsx`) per theme.
//   bun scripts/ui-gallery-shots.ts <out-dir> [dark|light|both]
import path from 'node:path'
import { mkdirSync } from 'node:fs'
import { launchFixture } from '../native/frame-harness.ts'

/** Scratch dirs under the output folder: a gallery window never reads the user's `~/.kybern`. */
const scratch = (out: string) => ({ KYBERN_DATA_DIR: path.resolve(out, '.scratch-data'), KYBERN_CLIENT_CONFIG_DIR: path.resolve(out, '.scratch-client') })

const out = process.argv[2] ?? 'ui-gallery'
const which = process.argv[3] ?? 'both'
mkdirSync(out, { recursive: true })
const shots: { name: string; env: Record<string, string> }[] = [
  { name: 'catalog', env: { KIT_SECTION: 'ui-catalog', KIT_SIZE: '1280x1500' } },
  { name: 'examples-1', env: { KIT_SECTION: 'ui-examples', UI_PAGE: '1', KIT_SIZE: '1280x1600' } },
  { name: 'examples-2', env: { KIT_SECTION: 'ui-examples', UI_PAGE: '2', KIT_SIZE: '1280x1600' } },
  { name: 'stream', env: { KIT_SECTION: 'ui-stream', UI_EXAMPLE: 'test-durations', KIT_SIZE: '1280x760' } },
  { name: 'examples-wide', env: { KIT_SECTION: 'ui-examples', UI_PAGE: '1', UI_WIDTH: '1152', UI_ACROSS: '1', KIT_SIZE: '1280x2100' } },
  { name: 'examples-narrow-1', env: { KIT_SECTION: 'ui-examples', UI_PAGE: '1', UI_WIDTH: '360', UI_ACROSS: '3', KIT_SIZE: '1280x1300' } },
  { name: 'examples-narrow-2', env: { KIT_SECTION: 'ui-examples', UI_PAGE: '2', UI_WIDTH: '360', UI_ACROSS: '3', KIT_SIZE: '1280x1300' } },
  { name: 'stress-1', env: { KIT_SECTION: 'ui-stress', UI_PAGE: '1', KIT_SIZE: '1280x1500' } },
  { name: 'stress-2', env: { KIT_SECTION: 'ui-stress', UI_PAGE: '2', KIT_SIZE: '1280x1500' } },
  { name: 'stress-3', env: { KIT_SECTION: 'ui-stress', UI_PAGE: '3', UI_WIDTH: '560', UI_ACROSS: '2', KIT_SIZE: '1280x1700' } },
  { name: 'stress-4', env: { KIT_SECTION: 'ui-stress', UI_PAGE: '4', UI_WIDTH: '560', UI_ACROSS: '2', KIT_SIZE: '1280x1300' } },
  { name: 'hand-1', env: { KIT_SECTION: 'ui-hand', UI_PAGE: '1', KIT_SIZE: '1280x1400' } },
  { name: 'hand-2', env: { KIT_SECTION: 'ui-hand', UI_PAGE: '2', KIT_SIZE: '1280x1400' } },
]
const only = process.env.UI_SHOT?.split(',')
const jobs = (which === 'both' ? ['dark', 'light'] : [which]).flatMap(theme => shots.filter(s => !only || only.includes(s.name)).map(shot => ({ theme, shot })))
// One window at a time (`UI_WINDOWS` for more): each renders in software where there is no GPU.
async function worker(n: number) {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const { theme, shot } = job
    const f = await launchFixture(path.join(import.meta.dir, 'kit9-gallery-entry.tsx'), { ...scratch(path.join(out, `.w${n}`)), ...shot.env, GPUIX_BACKGROUND: '1', KYBERN_APPEARANCE: theme, KYBERN_OPAQUE: process.env.KYBERN_OPAQUE ?? '1', KYBERN_REDUCED_MOTION: '1' })
    try {
      await f.app.getByTestId('ui-gallery').waitFor({ timeoutMs: 60_000 })
      await Bun.sleep(1400)
      await f.app.screenshot({ path: path.join(out, `ui-${shot.name}-${theme}.png`) })
      console.log('shot', shot.name, theme)
    } finally { await f.close() }
  }
}
await Promise.all(Array.from({ length: Number(process.env.UI_WINDOWS ?? 1) }, (_, i) => worker(i)))
process.exit(0)
