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
  { name: 'hand-1', env: { KIT_SECTION: 'ui-hand', UI_PAGE: '1', KIT_SIZE: '1280x1400' } },
  { name: 'hand-2', env: { KIT_SECTION: 'ui-hand', UI_PAGE: '2', KIT_SIZE: '1280x1400' } },
]
const only = process.env.UI_SHOT
for (const theme of which === 'both' ? ['dark', 'light'] : [which]) {
  for (const shot of shots.filter(s => !only || s.name === only)) {
    const f = await launchFixture(path.join(import.meta.dir, 'kit9-gallery-entry.tsx'), { ...scratch(out), ...shot.env, GPUIX_BACKGROUND: '1', KYBERN_APPEARANCE: theme, KYBERN_OPAQUE: '1', KYBERN_REDUCED_MOTION: '1' })
    try {
      await f.app.getByTestId('ui-gallery').waitFor({ timeoutMs: 60_000 })
      await Bun.sleep(900)
      await f.app.screenshot({ path: path.join(out, `ui-${shot.name}-${theme}.png`) })
      console.log('shot', shot.name, theme)
    } finally { await f.close() }
  }
}
process.exit(0)
